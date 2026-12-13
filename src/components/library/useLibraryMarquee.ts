import { useCallback, useLayoutEffect, useRef, type MouseEvent, type PointerEvent, type RefObject } from 'react';
import { intersectsSelection, marqueeScrollStep, sameSelection, selectionRect, type SelectionRect } from '../../features/library/library-selection';
import { clamp } from '../../utils';
import { hasNativeContextMenu, hasOpenPopup } from '../common/menu-items';

const MOVEMENT_THRESHOLD = 5;

interface MarqueeOptions {
  bookItemsRef: RefObject<HTMLDivElement | null>;
  selectedIds: ReadonlySet<string>;
  onChange: (ids: Set<string>) => void;
  onSelect: () => void;
  onActivityChange: (active: boolean) => void;
}

function isMarqueeSurface(target: EventTarget, canvas: HTMLElement): boolean {
  if (!(target instanceof Element) || !canvas.contains(target) || hasNativeContextMenu(target) || target.closest(
    '[data-book-id], [data-shelf-id], [role="menu"], [role="button"], [role="link"], [draggable="true"], label, summary, h1, h2, h3, h4, p',
  )) return false;
  const main = canvas.querySelector(':scope > main');
  return Boolean(main && (target === canvas || main.contains(target)));
}

/** Runs one pointer gesture against the library's existing selection state. */
export function useLibraryMarquee({ bookItemsRef, selectedIds, onChange, onSelect, onActivityChange }: MarqueeOptions) {
  const rectangleRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<((commit: boolean, unmount?: boolean, restore?: boolean) => void) | null>(null);
  const suppressClickRef = useRef(false);
  const emptyClickReadyRef = useRef(false);

  useLayoutEffect(() => () => gestureRef.current?.(false, true), []);

  const cancel = useCallback((restore = true) => gestureRef.current?.(false, false, restore), []);
  const isRunning = useCallback(() => Boolean(gestureRef.current), []);

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary || gestureRef.current) return;
    suppressClickRef.current = false;
    emptyClickReadyRef.current = false;
    if (event.pointerType === 'touch') return;
    const canvas = event.currentTarget;
    const preview = rectangleRef.current;
    if (!preview || !isMarqueeSurface(event.target, canvas)) return;
    if (hasOpenPopup()) return;
    const feed = bookItemsRef.current ?? canvas;
    const rectangle = preview;

    const { pointerId } = event;
    const initialX = event.clientX;
    const initialY = event.clientY;
    const additive = event.ctrlKey || event.metaKey;
    const unmodified = !additive && !event.shiftKey && !event.altKey;
    const scroller = document.scrollingElement ?? document.documentElement;
    const start = { x: initialX + scroller.scrollLeft, y: initialY + scroller.scrollTop };
    const initialIds = new Set(selectedIds);
    const header = document.querySelector('header');
    const footer = document.querySelector('footer[aria-label="Continue Reading"]');
    const scrollTopEdge = Math.max(0, header?.getBoundingClientRect().bottom ?? 0);
    const scrollBottomEdge = Math.min(document.documentElement.clientHeight || window.innerHeight,
      footer?.getBoundingClientRect().top ?? Infinity);
    let currentX = initialX;
    let currentY = initialY;
    let active = false;
    let frame = 0;
    let latestSelection = initialIds;
    let hit = false;
    let geometry: { feed: SelectionRect; canvas: DOMRect; cards: { id: string; rect: SelectionRect }[] } | undefined;

    // A press on bare canvas can still become an ordinary click. Suppress its native selection start.
    event.preventDefault();

    function updateSelection() {
      const scrollX = scroller.scrollLeft;
      const scrollY = scroller.scrollTop;
      const toDocument = (rect: DOMRect): SelectionRect => ({
        left: rect.left + scrollX, top: rect.top + scrollY, right: rect.right + scrollX, bottom: rect.bottom + scrollY,
      });
      const bounds = toDocument(feed.getBoundingClientRect());
      const cached = geometry?.feed;
      // Scrolling translates the whole feed. A changed feed box indicates reflow and invalidates the cached cards.
      if (!geometry || !cached || Math.abs(bounds.left - cached.left) > 0.5 || Math.abs(bounds.top - cached.top) > 0.5 ||
          Math.abs(bounds.right - cached.right) > 0.5 || Math.abs(bounds.bottom - cached.bottom) > 0.5) {
        const cards = Array.from(feed.querySelectorAll<HTMLElement>('[data-book-id]'), (element) => ({
          id: element.dataset.bookId!, rect: toDocument(element.getBoundingClientRect()),
        }));
        geometry = { feed: bounds, canvas: canvas.getBoundingClientRect(), cards };
      }

      const { left, right } = geometry.canvas;
      const box = selectionRect(start, {
        x: clamp(currentX, left, right) + scrollX,
        y: clamp(currentY, scrollTopEdge, scrollBottomEdge) + scrollY,
      });
      const x = clamp(box.left - scrollX, left, right);
      const y = clamp(box.top - scrollY, scrollTopEdge, scrollBottomEdge);
      rectangle.style.transform = `translate(${x}px, ${y}px)`;
      rectangle.style.width = `${clamp(box.right - scrollX, left, right) - x}px`;
      rectangle.style.height = `${clamp(box.bottom - scrollY, scrollTopEdge, scrollBottomEdge) - y}px`;

      const next = new Set(initialIds);
      hit = false;
      for (const card of geometry.cards) {
        if (!intersectsSelection(box, card.rect)) continue;
        hit = true;
        if (!additive && initialIds.has(card.id)) next.delete(card.id);
        else next.add(card.id);
      }
      if (!sameSelection(latestSelection, next)) {
        latestSelection = next;
        onChange(next);
      }
    }

    function schedule() {
      if (!active || frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const step = marqueeScrollStep(currentY, scrollTopEdge, scrollBottomEdge, scroller.scrollTop,
          scroller.scrollHeight - scroller.clientHeight);
        const previousScroll = scroller.scrollTop;
        if (step) scroller.scrollTop += step;
        updateSelection();
        if (scroller.scrollTop !== previousScroll) schedule();
      });
    }

    function move(pointer: globalThis.PointerEvent) {
      if (pointer.pointerId !== pointerId) return;
      currentX = pointer.clientX;
      currentY = pointer.clientY;
      if (!active && Math.hypot(currentX - initialX, currentY - initialY) >= MOVEMENT_THRESHOLD) {
        active = true;
        suppressClickRef.current = true;
        canvas.setAttribute('data-marquee-active', '');
        onActivityChange(true);
        try { canvas.setPointerCapture(pointerId); } catch { /* Window listeners also cover unsupported capture. */ }
      }
      schedule();
    }

    function release(pointer: globalThis.PointerEvent) {
      if (pointer.pointerId !== pointerId) return;
      currentX = pointer.clientX;
      currentY = pointer.clientY;
      finish(pointer.button === 0);
    }

    function abort(pointer: globalThis.PointerEvent) {
      if (pointer.pointerId === pointerId) finish(false);
    }

    function cancelGesture() { finish(false); }

    function finish(commit: boolean, unmount = false, restore = true) {
      gestureRef.current = null;
      window.cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', abort, true);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', cancelGesture);
      window.removeEventListener('blur', cancelGesture);
      canvas.removeEventListener('lostpointercapture', abort);
      try {
        if (canvas.hasPointerCapture?.(pointerId)) canvas.releasePointerCapture(pointerId);
      } catch { /* The browser may have released capture during cancellation. */ }
      if (!active) {
        emptyClickReadyRef.current = commit && unmodified && Math.hypot(currentX - initialX, currentY - initialY) < MOVEMENT_THRESHOLD;
        return;
      }

      if (commit) updateSelection();
      canvas.removeAttribute('data-marquee-active');
      if (unmount) return;
      onActivityChange(false);
      if (commit && hit && latestSelection.size) onSelect();
      if (!commit && restore && !sameSelection(latestSelection, initialIds)) onChange(initialIds);
    }

    gestureRef.current = finish;
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', abort, true);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', cancelGesture);
    window.addEventListener('blur', cancelGesture);
    canvas.addEventListener('lostpointercapture', abort);
  }

  function suppressClick(event: MouseEvent) {
    if (!suppressClickRef.current || event.detail === 0) return false;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function isEmptyClick(event: MouseEvent<HTMLDivElement>) {
    const ready = emptyClickReadyRef.current;
    emptyClickReadyRef.current = false;
    return ready && event.button === 0 && event.detail > 0 && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
      isMarqueeSurface(event.target, event.currentTarget);
  }

  return { rectangleRef, onPointerDown, suppressClick, isEmptyClick, cancel, isRunning };
}
