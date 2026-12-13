import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Book, LibraryLayout } from '../../types/book';
import {
  classifySpatialDragHit,
  getDraggedPreviewRect,
  type DragTargetCandidate,
  type ItemLayoutRect,
} from './drag-geometry';
import {
  createInitialDragIntentState,
  getScheduledIntentTimer,
  resolveDragIntentDrop,
  stepDragIntent,
  type DragIntentState,
} from './drag-intent';
import { DEFAULT_DRAG_THRESHOLDS } from './drag-thresholds';

interface BookPointerDrag {
  bookId: string;
  pointerId: number;
  pointerType: string;
  captureElement: HTMLElement;
  startX: number;
  startY: number;
  startTimestampMs: number;
  currentX: number;
  currentY: number;
  width: number;
  height: number;
  grabOffsetX: number;
  grabOffsetY: number;
  lastAppliedPreviewLeft: number | null;
  lastAppliedPreviewTop: number | null;
  cachedColumnCount: number | null;
  active: boolean;
  order: string[];
  startOrder: string[];
}

export interface BookDragPreview<T extends { id: string } = Book> {
  book: T;
  width: number;
  height: number;
  left: number;
  top: number;
}

const TOUCH_SLOP_PX = 14;
const TOUCH_HOLD_DELAY_MS = 180;
const REORDER_ITEMS = '[data-reorder-id], [data-book-id]';
const reorderId = (element: HTMLElement) => element.dataset.reorderId ?? element.dataset.bookId;

// FLIP animations translate cards visually while their layout slots have already
// moved. Use the untransformed layout box for hit testing so an in-flight
// animation cannot change the reorder decision underneath a slow pointer.
function getBookLayoutRect(element: HTMLElement, parentRectCache: Map<HTMLElement, DOMRect>): ItemLayoutRect {
  const offsetParent = element.offsetParent;
  if (!(offsetParent instanceof HTMLElement)) {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  }

  let parentRect = parentRectCache.get(offsetParent);
  if (!parentRect) {
    parentRect = offsetParent.getBoundingClientRect();
    parentRectCache.set(offsetParent, parentRect);
  }
  const left = parentRect.left + offsetParent.clientLeft + element.offsetLeft - offsetParent.scrollLeft;
  const top = parentRect.top + offsetParent.clientTop + element.offsetTop - offsetParent.scrollTop;
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function measureGridColumnCount(container: HTMLElement | null, layout: LibraryLayout): number {
  if (layout !== 'grid' || !container) return 1;
  return Math.max(1, getComputedStyle(container).gridTemplateColumns.split(' ').filter(Boolean).length);
}

function buildReorderFromSlot(
  currentOrder: string[],
  sourceId: string,
  targetId: string,
  afterTarget: boolean,
) {
  const sourceIndex = currentOrder.indexOf(sourceId);
  const targetIndex = currentOrder.indexOf(targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return null;

  const nextOrder = [...currentOrder];
  nextOrder.splice(sourceIndex, 1);
  let insertAt = nextOrder.indexOf(targetId);
  if (insertAt < 0) return null;
  if (afterTarget) insertAt++;
  nextOrder.splice(insertAt, 0, sourceId);

  if (nextOrder.every((id, index) => id === currentOrder[index])) return null;

  const affectedStart = Math.min(sourceIndex, targetIndex);
  const affectedEnd = Math.max(sourceIndex, targetIndex);
  return {
    nextOrder,
    targetId,
    afterTarget,
    insertAt,
    affectedIds: new Set(currentOrder.slice(affectedStart, affectedEnd + 1)),
  };
}

interface BookReorderOptions<T extends { id: string }> {
  books: T[];
  layout: LibraryLayout;
  onCommit: (order: string[]) => void;
  canGroup?: (sourceId: string, targetId: string) => boolean;
  onGroup?: (sourceId: string, targetId: string) => void;
  enabled?: boolean;
}

/** Shared pointer-based reordering and optional grouping for library items and series volumes. */
export function useBookReorder<T extends { id: string }>({
  books,
  layout,
  onCommit,
  canGroup,
  onGroup,
  enabled = true,
}: BookReorderOptions<T>) {
  const [draggingBookId, setDraggingBookId] = useState<string | null>(null);
  const [dragOrder, setDragOrder] = useState<string[] | null>(null);
  const [groupingPendingTargetId, setGroupingPendingTargetId] = useState<string | null>(null);
  const [groupingTargetId, setGroupingTargetId] = useState<string | null>(null);
  const draggedIdRef = useRef<string | null>(null);
  const groupingPendingTargetIdRef = useRef<string | null>(null);
  const groupingTargetIdRef = useRef<string | null>(null);
  const intentStateRef = useRef<DragIntentState>(createInitialDragIntentState());
  const intentGenerationRef = useRef(0);
  const intentTimerRef = useRef<{
    timerId: number;
    generation: number;
    kind: 'grouping' | 'reorder';
    targetId: string;
    milestone: 'bubble' | 'active' | null;
    slotKey: string | null;
  } | null>(null);
  const pointerDragRef = useRef<BookPointerDrag | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const autoScrollSpeedRef = useRef<number>(0);
  const [dragPreview, setDragPreview] = useState<BookDragPreview<T> | null>(null);
  const dragPreviewElementRef = useRef<HTMLDivElement | null>(null);
  const suppressBookClickRef = useRef(false);
  const suppressBookClickTimerRef = useRef<number | null>(null);
  const bookItemsRef = useRef<HTMLDivElement | null>(null);
  const pendingReorderPositionsRef = useRef<Map<string, DOMRect> | null>(null);
  const reorderAnimationsRef = useRef(new WeakMap<HTMLElement, Animation>());

  const orderedBooks = useMemo(() => {
    if (!dragOrder) return books;
    const positions = new Map(dragOrder.map((id, index) => [id, index]));
    return [...books].sort((left, right) => (positions.get(left.id) ?? positions.size) - (positions.get(right.id) ?? positions.size));
  }, [books, dragOrder]);

  useLayoutEffect(() => {
    const previousPositions = pendingReorderPositionsRef.current;
    pendingReorderPositionsRef.current = null;
    const container = bookItemsRef.current;
    if (!previousPositions || !container || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const elementsById = new Map<string, HTMLElement>();
    container.querySelectorAll<HTMLElement>(REORDER_ITEMS).forEach((element) => {
      const id = reorderId(element);
      if (id) elementsById.set(id, element);
    });

    for (const [bookId, previousRect] of previousPositions) {
      const element = elementsById.get(bookId);
      if (!element) continue;
      const nextRect = element.getBoundingClientRect();
      const deltaX = previousRect.left - nextRect.left;
      const deltaY = previousRect.top - nextRect.top;
      if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) continue;

      reorderAnimationsRef.current.get(element)?.cancel();
      const animation = element.animate(
        [
          { transform: `translate3d(${deltaX}px, ${deltaY}px, 0)` },
          { transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: 190, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      );
      reorderAnimationsRef.current.set(element, animation);
    }
  }, [orderedBooks, layout]);

  const captureBookPositions = (bookIds?: ReadonlySet<string>) => {
    const positions = new Map<string, DOMRect>();
    bookItemsRef.current?.querySelectorAll<HTMLElement>(REORDER_ITEMS).forEach((element) => {
      const id = reorderId(element);
      if (id && (!bookIds || bookIds.has(id))) positions.set(id, element.getBoundingClientRect());
    });
    return positions;
  };

  const cancelBookReorderAnimations = (bookIds?: ReadonlySet<string>) => {
    bookItemsRef.current?.querySelectorAll<HTMLElement>(REORDER_ITEMS).forEach((element) => {
      const id = reorderId(element);
      if (!id || (bookIds && !bookIds.has(id))) return;
      reorderAnimationsRef.current.get(element)?.cancel();
      reorderAnimationsRef.current.delete(element);
    });
  };

  const setGroupingVisual = useCallback((pendingId: string | null, activeId: string | null) => {
    if (groupingPendingTargetIdRef.current !== pendingId) {
      groupingPendingTargetIdRef.current = pendingId;
      setGroupingPendingTargetId(pendingId);
    }
    if (groupingTargetIdRef.current !== activeId) {
      groupingTargetIdRef.current = activeId;
      setGroupingTargetId(activeId);
    }
  }, []);

  const clearIntentTimer = useCallback(() => {
    intentGenerationRef.current += 1;
    if (intentTimerRef.current !== null) {
      window.clearTimeout(intentTimerRef.current.timerId);
      intentTimerRef.current = null;
    }
  }, []);

  const resetDragIntent = useCallback(() => {
    clearIntentTimer();
    intentStateRef.current = createInitialDragIntentState();
    setGroupingVisual(null, null);
  }, [clearIntentTimer, setGroupingVisual]);

  const collectDragCandidates = useCallback((sourceId: string): DragTargetCandidate[] => {
    const container = bookItemsRef.current;
    if (!container) return [];
    const parentRectCache = new Map<HTMLElement, DOMRect>();
    const candidates: DragTargetCandidate[] = [];
    container.querySelectorAll<HTMLElement>(REORDER_ITEMS).forEach((element) => {
      const id = reorderId(element);
      if (!id || id === sourceId) return;
      candidates.push({
        id,
        rect: getBookLayoutRect(element, parentRectCache),
        groupingEligible: Boolean(canGroup?.(sourceId, id)),
      });
    });
    return candidates;
  }, [canGroup]);

  const applyReorder = useCallback((reorder: NonNullable<ReturnType<typeof buildReorderFromSlot>>) => {
    const drag = pointerDragRef.current;
    if (!drag) return;
    pendingReorderPositionsRef.current = captureBookPositions(reorder.affectedIds);
    // Capture current mid-flight positions and clear overlapping animations so
    // rapid consecutive reorders remain responsive and glide smoothly from here.
    cancelBookReorderAnimations(reorder.affectedIds);
    drag.order = reorder.nextOrder;
    setDragOrder(reorder.nextOrder);
  }, []);

  const evaluateDragIntentRef = useRef<(clientX: number, clientY: number) => void>(() => {});
  const syncIntentTimerRef = useRef<(nextState: DragIntentState) => void>(() => {});

  const getActualPreviewRect = (drag: BookPointerDrag, clientX: number, clientY: number): ItemLayoutRect => {
    const computedRect = getDraggedPreviewRect(
      clientX,
      clientY,
      { width: drag.width, height: drag.height },
      { offsetX: drag.grabOffsetX, offsetY: drag.grabOffsetY },
    );
    const previewElement = dragPreviewElementRef.current;
    if (previewElement) {
      const liveRect = previewElement.getBoundingClientRect();
      const matchesLastApplied =
        drag.lastAppliedPreviewLeft !== null &&
        drag.lastAppliedPreviewTop !== null &&
        Math.abs(liveRect.left - drag.lastAppliedPreviewLeft) < 0.5 &&
        Math.abs(liveRect.top - drag.lastAppliedPreviewTop) < 0.5;
      if (liveRect.width > 0 && liveRect.height > 0 && !matchesLastApplied) {
        return {
          left: liveRect.left,
          top: liveRect.top,
          right: liveRect.right,
          bottom: liveRect.bottom,
          width: liveRect.width,
          height: liveRect.height,
        };
      }
    }
    return computedRect;
  };

  const syncIntentTimer = useCallback((nextState: DragIntentState) => {
    const nowMs = performance.now();
    const scheduled = getScheduledIntentTimer(nextState, nowMs);
    if (!scheduled) {
      clearIntentTimer();
      return;
    }

    const scheduledTargetId = scheduled.kind === 'grouping' ? scheduled.targetId : scheduled.slot.targetId;
    const scheduledMilestone = scheduled.kind === 'grouping' ? scheduled.milestone : null;
    const scheduledSlotKey = scheduled.kind === 'reorder'
      ? scheduled.slot.insertionIndex !== undefined
        ? `idx:${scheduled.slot.insertionIndex}`
        : `${scheduled.slot.targetId}:${scheduled.slot.afterTarget ? 'after' : 'before'}`
      : null;

    const existing = intentTimerRef.current;
    if (
      existing &&
      existing.kind === scheduled.kind &&
      (scheduled.kind === 'grouping'
        ? existing.targetId === scheduledTargetId && existing.milestone === scheduledMilestone
        : existing.slotKey === scheduledSlotKey)
    ) {
      return;
    }

    clearIntentTimer();
    const generation = intentGenerationRef.current;
    const timerId = window.setTimeout(() => {
      if (intentGenerationRef.current !== generation) return;
      intentTimerRef.current = null;

      const activeDrag = pointerDragRef.current;
      if (!activeDrag?.active) return;

      const tickNow = performance.now();
      const candidates = collectDragCandidates(activeDrag.bookId);
      const allowsGrouping = Boolean(canGroup && candidates.some((candidate) => candidate.groupingEligible));
      const settled = stepDragIntent(intentStateRef.current, { type: 'tick', nowMs: tickNow });
      intentStateRef.current = settled;

      if (settled.mode === 'grouping-active' && settled.activeGroupingTargetId) {
        if (!allowsGrouping || !canGroup?.(activeDrag.bookId, settled.activeGroupingTargetId)) {
          intentStateRef.current = stepDragIntent(settled, {
            type: 'target-invalidated',
            targetId: settled.activeGroupingTargetId,
          });
          setGroupingVisual(null, null);
          return;
        }
        setGroupingVisual(
          settled.groupingBubbleVisible ? settled.groupingTargetId : null,
          settled.activeGroupingTargetId,
        );
        return;
      }

      if (settled.mode === 'grouping-pending' && settled.groupingTargetId) {
        if (!allowsGrouping || !canGroup?.(activeDrag.bookId, settled.groupingTargetId)) {
          intentStateRef.current = stepDragIntent(settled, {
            type: 'target-invalidated',
            targetId: settled.groupingTargetId,
          });
          setGroupingVisual(null, null);
          return;
        }
        setGroupingVisual(settled.groupingBubbleVisible ? settled.groupingTargetId : null, null);
        syncIntentTimerRef.current(settled);
        return;
      }

      if (settled.mode === 'reorder-active' && settled.activeReorderSlot) {
        const reorder = buildReorderFromSlot(
          activeDrag.order,
          activeDrag.bookId,
          settled.activeReorderSlot.targetId,
          settled.activeReorderSlot.afterTarget,
        );
        if (reorder) applyReorder(reorder);
        return;
      }

      // If browser timer precision woke up 1ms before deadline, arm the tiny remainder instead of stalling.
      if (settled.mode === 'reorder-pending') {
        syncIntentTimerRef.current(settled);
      }
    }, Math.max(1, scheduled.delayMs));

    intentTimerRef.current = {
      timerId,
      generation,
      kind: scheduled.kind,
      targetId: scheduledTargetId,
      milestone: scheduledMilestone,
      slotKey: scheduledSlotKey,
    };
  }, [applyReorder, canGroup, clearIntentTimer, collectDragCandidates, setGroupingVisual]);

  useLayoutEffect(() => {
    syncIntentTimerRef.current = syncIntentTimer;
  }, [syncIntentTimer]);

  const evaluateDragIntent = useCallback((clientX: number, clientY: number) => {
    const drag = pointerDragRef.current;
    const containerRect = bookItemsRef.current?.getBoundingClientRect() ?? null;
    if (!drag?.active) {
      resetDragIntent();
      return;
    }

    const candidates = collectDragCandidates(drag.bookId);
    if (drag.cachedColumnCount === null) {
      drag.cachedColumnCount = measureGridColumnCount(bookItemsRef.current, layout);
    }
    const columnCount = drag.cachedColumnCount;
    const previewRect = getActualPreviewRect(drag, clientX, clientY);
    const lockedTargetId =
      intentStateRef.current.groupingTargetId ??
      intentStateRef.current.activeReorderSlot?.targetId ??
      intentStateRef.current.pendingReorderSlot?.targetId ??
      null;

    const hit = classifySpatialDragHit({
      containerRect: containerRect
        ? {
            left: containerRect.left,
            top: containerRect.top,
            right: containerRect.right,
            bottom: containerRect.bottom,
            width: containerRect.width,
            height: containerRect.height,
          }
        : null,
      candidates,
      pointer: { x: clientX, y: clientY },
      draggedPreviewRect: previewRect,
      columnCount,
      surroundingScale: DEFAULT_DRAG_THRESHOLDS.surroundingItemScale,
      lockedTargetId,
    });

    const candidateReorder =
      hit.targetId && hit.afterTarget !== null
        ? buildReorderFromSlot(drag.order, drag.bookId, hit.targetId, hit.afterTarget)
        : null;
    const displacesTarget = Boolean(candidateReorder);
    const allowsGrouping = Boolean(canGroup && candidates.some((candidate) => candidate.groupingEligible));

    const nextIntent = stepDragIntent(intentStateRef.current, {
      type: 'move',
      pointer: { clientX, clientY, timestampMs: performance.now() },
      hit,
      allowsGrouping,
      displacesTarget,
      insertionIndex: candidateReorder?.insertAt,
    });
    intentStateRef.current = nextIntent;

    setGroupingVisual(
      nextIntent.groupingBubbleVisible ? nextIntent.groupingTargetId : null,
      nextIntent.activeGroupingTargetId,
    );
    syncIntentTimer(nextIntent);

    if (nextIntent.mode === 'reorder-active' && candidateReorder) {
      applyReorder(candidateReorder);
    }
  }, [applyReorder, canGroup, collectDragCandidates, layout, resetDragIntent, setGroupingVisual, syncIntentTimer]);

  useLayoutEffect(() => {
    evaluateDragIntentRef.current = evaluateDragIntent;
  }, [evaluateDragIntent]);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const stopAutoScroll = useCallback(() => {
    autoScrollSpeedRef.current = 0;
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const triggerAutoScroll = (clientY: number) => {
    const edgeThreshold = 80;
    const maxScrollStep = 12;
    const viewportHeight = window.innerHeight;
    let scrollSpeed = 0;

    if (clientY < edgeThreshold) {
      const intensity = (edgeThreshold - Math.max(0, clientY)) / edgeThreshold;
      scrollSpeed = -Math.round(intensity * maxScrollStep);
    } else if (clientY > viewportHeight - edgeThreshold) {
      const intensity = (Math.min(viewportHeight, clientY) - (viewportHeight - edgeThreshold)) / edgeThreshold;
      scrollSpeed = Math.round(intensity * maxScrollStep);
    }

    autoScrollSpeedRef.current = scrollSpeed;

    if (scrollSpeed === 0) {
      stopAutoScroll();
      return;
    }

    if (autoScrollRafRef.current === null) {
      const step = () => {
        const currentDrag = pointerDragRef.current;
        const currentSpeed = autoScrollSpeedRef.current;
        if (!currentDrag?.active || currentSpeed === 0) {
          stopAutoScroll();
          return;
        }

        window.scrollBy(0, currentSpeed);
        evaluateDragIntent(currentDrag.currentX, currentDrag.currentY);
        autoScrollRafRef.current = window.requestAnimationFrame(step);
      };
      autoScrollRafRef.current = window.requestAnimationFrame(step);
    }
  };

  const handleBookPointerDown = useCallback((id: string, e: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled || e.button !== 0 || pointerDragRef.current) return;
    if ((e.target as HTMLElement).closest('button, a, input, [role="menu"]')) return;

    clearLongPressTimer();
    stopAutoScroll();

    const previewSource = e.currentTarget.querySelector<HTMLElement>('[data-drag-preview]');
    const sourceRect = previewSource?.getBoundingClientRect();
    const cardRect = e.currentTarget.getBoundingClientRect();
    const previewBounds = sourceRect && sourceRect.width > 0 && sourceRect.height > 0 ? sourceRect : cardRect;
    const width = Math.max(1, previewBounds.width);
    const height = Math.max(1, previewBounds.height);
    const currentOrder = books.map((book) => book.id);
    const targetElement = e.currentTarget;
    const targetPointerId = e.pointerId;
    const nowMs = performance.now();

    const drag: BookPointerDrag = {
      bookId: id,
      pointerId: targetPointerId,
      pointerType: e.pointerType,
      captureElement: targetElement,
      startX: e.clientX,
      startY: e.clientY,
      startTimestampMs: nowMs,
      currentX: e.clientX,
      currentY: e.clientY,
      width,
      height,
      grabOffsetX: width / 2,
      grabOffsetY: height / 2,
      lastAppliedPreviewLeft: null,
      lastAppliedPreviewTop: null,
      cachedColumnCount: measureGridColumnCount(bookItemsRef.current, layout),
      active: false,
      order: currentOrder,
      startOrder: currentOrder,
    };
    pointerDragRef.current = drag;

    if (e.pointerType === 'touch') {
      // Touch devices: wait for press-and-hold without moving to distinguish from scrolling
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        const currentDrag = pointerDragRef.current;
        if (!currentDrag || currentDrag.pointerId !== targetPointerId || currentDrag.active) return;

        currentDrag.active = true;
        draggedIdRef.current = currentDrag.bookId;
        pendingReorderPositionsRef.current = null;
        intentStateRef.current = createInitialDragIntentState({
          clientX: currentDrag.currentX,
          clientY: currentDrag.currentY,
          timestampMs: performance.now(),
        });
        setDraggingBookId(currentDrag.bookId);

        // Lock document-level panning during active touch drag
        document.body.style.touchAction = 'none';
        document.body.style.userSelect = 'none';

        const draggedBook = books.find((b) => b.id === currentDrag.bookId);
        if (draggedBook) {
          const initialLeft = currentDrag.currentX - currentDrag.grabOffsetX;
          const initialTop = currentDrag.currentY - currentDrag.grabOffsetY;
          currentDrag.lastAppliedPreviewLeft = initialLeft;
          currentDrag.lastAppliedPreviewTop = initialTop;
          setDragPreview({
            book: draggedBook,
            width: currentDrag.width,
            height: currentDrag.height,
            left: initialLeft,
            top: initialTop,
          });
        }

        try {
          targetElement.setPointerCapture(targetPointerId);
        } catch {
          // ignore if already captured or failed
        }

        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          try {
            navigator.vibrate(35);
          } catch {
            // vibration not supported or allowed
          }
        }

        suppressBookClickRef.current = true;
      }, TOUCH_HOLD_DELAY_MS);
    } else {
      // Mouse/pen: capture pointer immediately
      try {
        targetElement.setPointerCapture(e.pointerId);
      } catch {
        pointerDragRef.current = null;
      }
    }
  }, [enabled, books, layout, clearLongPressTimer, stopAutoScroll]);

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = pointerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    drag.currentX = e.clientX;
    drag.currentY = e.clientY;

    if (!drag.active) {
      const distance = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);

      if (drag.pointerType === 'touch') {
        // If finger moved > TOUCH_SLOP_PX before long press completed, user is scrolling
        if (distance > TOUCH_SLOP_PX) {
          clearLongPressTimer();
          pointerDragRef.current = null;
        }
        return;
      }

      if (distance < 6) return;

      drag.active = true;
      draggedIdRef.current = drag.bookId;
      pendingReorderPositionsRef.current = null;
      intentStateRef.current = createInitialDragIntentState({
        clientX: drag.startX,
        clientY: drag.startY,
        timestampMs: drag.startTimestampMs,
      });
      setDraggingBookId(drag.bookId);
      const draggedBook = books.find((book) => book.id === drag.bookId);
      if (draggedBook) {
        const initialLeft = e.clientX - drag.grabOffsetX;
        const initialTop = e.clientY - drag.grabOffsetY;
        drag.lastAppliedPreviewLeft = initialLeft;
        drag.lastAppliedPreviewTop = initialTop;
        setDragPreview({
          book: draggedBook,
          width: drag.width,
          height: drag.height,
          left: initialLeft,
          top: initialTop,
        });
      }
    }

    e.preventDefault();
    evaluateDragIntent(e.clientX, e.clientY);
    const left = e.clientX - drag.grabOffsetX;
    const top = e.clientY - drag.grabOffsetY;
    const previewElement = dragPreviewElementRef.current;
    if (previewElement) previewElement.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    drag.lastAppliedPreviewLeft = left;
    drag.lastAppliedPreviewTop = top;
    triggerAutoScroll(e.clientY);
  };

  const clearBookClickSuppression = useCallback(() => {
    suppressBookClickRef.current = false;
    if (suppressBookClickTimerRef.current !== null) {
      window.clearTimeout(suppressBookClickTimerRef.current);
      suppressBookClickTimerRef.current = null;
    }
  }, []);

  const shouldSuppressBookClick = useCallback(() => {
    if (!suppressBookClickRef.current) return false;
    clearBookClickSuppression();
    return true;
  }, [clearBookClickSuppression]);

  const finishBookPointerDrag = (e: ReactPointerEvent<HTMLDivElement>, canceled = false) => {
    const drag = pointerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    clearLongPressTimer();
    stopAutoScroll();
    document.body.style.touchAction = '';
    document.body.style.userSelect = '';

    if (drag.active) {
      e.preventDefault();
      const containerRect = bookItemsRef.current?.getBoundingClientRect();
      const pointerInsideCollection = Boolean(containerRect &&
        e.clientX >= containerRect.left && e.clientX <= containerRect.right &&
        e.clientY >= containerRect.top && e.clientY <= containerRect.bottom);

      const pointerMoved = e.clientX !== drag.currentX || e.clientY !== drag.currentY;
      if (!canceled && pointerInsideCollection && (pointerMoved || intentStateRef.current.groupingTargetId)) {
        if (intentStateRef.current.groupingTargetId) drag.cachedColumnCount = null;
        drag.currentX = e.clientX;
        drag.currentY = e.clientY;
        evaluateDragIntent(e.clientX, e.clientY);
      }

      const candidates = !canceled && pointerInsideCollection ? collectDragCandidates(drag.bookId) : [];
      const allowsGrouping = Boolean(canGroup && candidates.some((candidate) => candidate.groupingEligible));
      const dropDecision = !canceled && pointerInsideCollection
        ? resolveDragIntentDrop(intentStateRef.current, performance.now(), allowsGrouping)
        : { action: 'none' as const };

      resetDragIntent();

      if (dropDecision.action === 'group' && canGroup?.(drag.bookId, dropDecision.targetId)) {
        pendingReorderPositionsRef.current = captureBookPositions();
        cancelBookReorderAnimations();
        onGroup?.(drag.bookId, dropDecision.targetId);
      } else {
        let finalOrder = drag.order;
        if (dropDecision.action === 'reorder') {
          const dropReorder = buildReorderFromSlot(
            finalOrder,
            drag.bookId,
            dropDecision.slot.targetId,
            dropDecision.slot.afterTarget,
          );
          if (dropReorder) finalOrder = dropReorder.nextOrder;
        }
        const didReorder = finalOrder.some((bookId, index) => bookId !== drag.startOrder[index]);
        if (!canceled && pointerInsideCollection && didReorder) {
          onCommit(finalOrder);
        } else {
          pendingReorderPositionsRef.current = captureBookPositions();
          cancelBookReorderAnimations();
        }
      }

      clearBookClickSuppression();
      suppressBookClickRef.current = true;
      suppressBookClickTimerRef.current = window.setTimeout(clearBookClickSuppression, 250);
    } else {
      resetDragIntent();
    }

    try {
      if (drag.captureElement.hasPointerCapture(drag.pointerId)) {
        drag.captureElement.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // The browser may already have released capture after a canceled pointer sequence.
    }

    pointerDragRef.current = null;
    setDragOrder(null);
    draggedIdRef.current = null;
    setDraggingBookId(null);
    setDragPreview(null);
  };

  // Cleanup drag timers on unmount or blur, and intercept active touch moves
  const cancelActiveDrag = useCallback(() => {
    clearBookClickSuppression();
    clearLongPressTimer();
    resetDragIntent();
    stopAutoScroll();
    document.body.style.touchAction = '';
    document.body.style.userSelect = '';
    if (pointerDragRef.current?.active) {
      pendingReorderPositionsRef.current = captureBookPositions();
      cancelBookReorderAnimations();
      setDragOrder(null);
    }
    pointerDragRef.current = null;
    draggedIdRef.current = null;
    setDraggingBookId(null);
    setDragPreview(null);
  }, [clearBookClickSuppression, clearLongPressTimer, resetDragIntent, stopAutoScroll]);

  useEffect(() => {
    if (!enabled && pointerDragRef.current) {
      cancelActiveDrag();
    }
  }, [enabled, cancelActiveDrag]);

  useEffect(() => {
    const handleWindowTouchMove = (e: TouchEvent) => {
      // When a touch drag is active, cancel native viewport scrolling so the drag stays
      // fully under application control and the browser does not abort via pointercancel.
      if (pointerDragRef.current?.active) {
        if (e.cancelable) {
          e.preventDefault();
        }
      }
    };

    const handleWindowScroll = () => {
      const currentDrag = pointerDragRef.current;
      if (currentDrag?.active && autoScrollRafRef.current === null) {
        evaluateDragIntentRef.current(currentDrag.currentX, currentDrag.currentY);
      }
    };

    const handleWindowResize = () => {
      const currentDrag = pointerDragRef.current;
      if (!currentDrag) return;
      currentDrag.cachedColumnCount = null;
      if (currentDrag.active) evaluateDragIntentRef.current(currentDrag.currentX, currentDrag.currentY);
    };

    window.addEventListener('touchmove', handleWindowTouchMove, { passive: false });
    window.addEventListener('scroll', handleWindowScroll, { passive: true, capture: true });
    window.addEventListener('resize', handleWindowResize, { passive: true });
    window.addEventListener('blur', cancelActiveDrag);
    return () => {
      clearLongPressTimer();
      resetDragIntent();
      stopAutoScroll();
      if (pointerDragRef.current?.active) {
        document.body.style.touchAction = '';
        document.body.style.userSelect = '';
      }
      clearBookClickSuppression();
      window.removeEventListener('touchmove', handleWindowTouchMove);
      window.removeEventListener('scroll', handleWindowScroll, { capture: true });
      window.removeEventListener('resize', handleWindowResize);
      window.removeEventListener('blur', cancelActiveDrag);
    };
  }, [cancelActiveDrag, clearBookClickSuppression, clearLongPressTimer, resetDragIntent, stopAutoScroll]);

  useEffect(() => {
    const activeTarget =
      groupingPendingTargetIdRef.current ??
      groupingTargetIdRef.current ??
      intentStateRef.current.groupingTargetId ??
      intentStateRef.current.pendingReorderSlot?.targetId ??
      intentStateRef.current.activeReorderSlot?.targetId;
    if (activeTarget && !books.some((book) => book.id === activeTarget)) {
      intentStateRef.current = stepDragIntent(intentStateRef.current, {
        type: 'target-invalidated',
        targetId: activeTarget,
      });
      clearIntentTimer();
      setGroupingVisual(null, null);
    }
  }, [books, clearIntentTimer, setGroupingVisual]);

  return {
    orderedBooks,
    bookItemsRef,
    dragPreview,
    dragPreviewElementRef,
    draggingBookId,
    groupingPendingTargetId,
    groupingTargetId,
    shouldSuppressBookClick,
    isDragActive: () => Boolean(pointerDragRef.current?.active),
    handleBookPointerDown,
    pointerHandlers: {
      onPointerMove: handlePointerMove,
      onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => finishBookPointerDrag(event),
      onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => finishBookPointerDrag(event, true),
      onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => {
        if (pointerDragRef.current) event.preventDefault();
      },
    },
  };
}
