import { resolveDragThresholds, type DragThresholds } from './drag-thresholds';

export interface ItemLayoutRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface DragPoint {
  x: number;
  y: number;
}

export interface PointerSample {
  clientX: number;
  clientY: number;
  timestampMs: number;
}

export interface PointerVelocity {
  vx: number;
  vy: number;
  speedPxPerMs: number;
  dx: number;
  dy: number;
  dtMs: number;
}

export interface OverlapMetrics {
  intersectionArea: number;
  draggedOverlapRatio: number;
  targetOverlapRatio: number;
  normalizedCenterDistance: number;
}

export interface DragTargetCandidate {
  id: string;
  rect: ItemLayoutRect;
  groupingEligible: boolean;
}

export type SpatialDragZone =
  | 'outside-container'
  | 'grouping-target'
  | 'reorder-slot'
  | 'neutral-dead-zone';

export interface SpatialDragHit {
  zone: SpatialDragZone;
  targetId: string | null;
  afterTarget: boolean | null;
  pointerInsideTarget: boolean;
  coverOverlap: OverlapMetrics;
}

export interface SpatialDragHitInput {
  containerRect: ItemLayoutRect | null;
  candidates: readonly DragTargetCandidate[];
  pointer: DragPoint;
  draggedPreviewRect: ItemLayoutRect;
  columnCount: number;
  surroundingScale?: number;
  lockedTargetId?: string | null;
  thresholds?: Partial<DragThresholds>;
}

const EMPTY_OVERLAP: OverlapMetrics = {
  intersectionArea: 0,
  draggedOverlapRatio: 0,
  targetOverlapRatio: 0,
  normalizedCenterDistance: Number.POSITIVE_INFINITY,
};

export function createLayoutRect(left: number, top: number, width: number, height: number): ItemLayoutRect {
  const safeWidth = Math.max(0, width);
  const safeHeight = Math.max(0, height);
  return {
    left,
    top,
    right: left + safeWidth,
    bottom: top + safeHeight,
    width: safeWidth,
    height: safeHeight,
  };
}

/** Returns the scaled visual card bounds centered inside its original layout slot. */
export function getScaledLayoutRect(rect: ItemLayoutRect, scale: number): ItemLayoutRect {
  if (scale >= 1 || scale <= 0 || rect.width <= 0 || rect.height <= 0) return rect;
  const insetX = (rect.width * (1 - scale)) / 2;
  const insetY = (rect.height * (1 - scale)) / 2;
  return {
    left: rect.left + insetX,
    top: rect.top + insetY,
    right: rect.right - insetX,
    bottom: rect.bottom - insetY,
    width: rect.width * scale,
    height: rect.height * scale,
  };
}

export interface PreviewGrabOffset {
  offsetX: number;
  offsetY: number;
}

/** Builds a floating preview bounding rect anchored by pointer position and optional grab offset. */
export function getDraggedPreviewRect(
  clientX: number,
  clientY: number,
  previewSize: { width: number; height: number },
  grabOffset?: PreviewGrabOffset,
): ItemLayoutRect {
  if (previewSize.width <= 0 || previewSize.height <= 0) {
    return createLayoutRect(clientX, clientY, 0, 0);
  }
  const offsetX = grabOffset?.offsetX ?? previewSize.width / 2;
  const offsetY = grabOffset?.offsetY ?? previewSize.height / 2;
  return createLayoutRect(
    clientX - offsetX,
    clientY - offsetY,
    previewSize.width,
    previewSize.height,
  );
}

/** Computes pointer movement velocity between two samples; clamps non-positive dt to zero speed. */
export function computePointerVelocity(
  previous: PointerSample | null,
  current: PointerSample,
): PointerVelocity {
  if (!previous) {
    return { vx: 0, vy: 0, speedPxPerMs: 0, dx: 0, dy: 0, dtMs: 0 };
  }
  const dx = current.clientX - previous.clientX;
  const dy = current.clientY - previous.clientY;
  const dtMs = current.timestampMs - previous.timestampMs;
  if (dtMs <= 0) {
    return { vx: 0, vy: 0, speedPxPerMs: 0, dx, dy, dtMs: 0 };
  }
  return {
    vx: dx / dtMs,
    vy: dy / dtMs,
    speedPxPerMs: Math.hypot(dx, dy) / dtMs,
    dx,
    dy,
    dtMs,
  };
}

export function getRectCenter(rect: ItemLayoutRect): DragPoint {
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  };
}

export function isPointInsideRect(rect: ItemLayoutRect, clientX: number, clientY: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom
  );
}

function getGroupingInsets(rect: ItemLayoutRect, columnCount: number) {
  if (columnCount > 1) {
    return {
      insetX: Math.min(rect.width * 0.22, Math.max(12, Math.min(28, rect.width * 0.14))),
      insetY: Math.min(rect.height * 0.20, Math.max(12, Math.min(28, rect.height * 0.10))),
    };
  }
  return {
    insetX: Math.min(rect.width * 0.12, 16),
    insetY: Math.min(rect.height * 0.24, Math.max(14, Math.min(36, rect.height * 0.20))),
  };
}

/**
 * Returns true when the pointer sits inside the central overlap zone of an
 * unscaled card/row, separated from outer insertion edges and gaps.
 */
export function isPointInGroupingZone(
  rect: ItemLayoutRect,
  clientX: number,
  clientY: number,
  columnCount: number,
  hysteresisPx = 0,
): boolean {
  if (!isPointInsideRect(rect, clientX, clientY)) return false;
  const { insetX, insetY } = getGroupingInsets(rect, columnCount);
  const clampedHysteresis = Math.max(0, hysteresisPx);
  const effectiveInsetX = clampedHysteresis > 0 ? Math.max(4, insetX - clampedHysteresis) : insetX;
  const effectiveInsetY = clampedHysteresis > 0 ? Math.max(4, insetY - clampedHysteresis) : insetY;
  return (
    clientX >= rect.left + effectiveInsetX &&
    clientX <= rect.right - effectiveInsetX &&
    clientY >= rect.top + effectiveInsetY &&
    clientY <= rect.bottom - effectiveInsetY
  );
}

/**
 * Resolves insertion side (before/after) outside a card's visual boundary using
 * outer gaps directly and normalized edge dominance inside the card.
 */
export function getEdgeInsertionAfterTarget(
  rect: ItemLayoutRect,
  clientX: number,
  clientY: number,
  columnCount: number,
): boolean | null {
  if (columnCount <= 1) {
    const verticalDeadZone = Math.max(12, Math.min(28, rect.height * 0.08));
    const verticalOffset = clientY - (rect.top + rect.height / 2);
    if (Math.abs(verticalOffset) <= verticalDeadZone) return null;
    return verticalOffset > 0;
  }

  if (clientY < rect.top) return false;
  if (clientY > rect.bottom) return true;
  if (clientX < rect.left) return false;
  if (clientX > rect.right) return true;

  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  const dxNorm = Math.abs(clientX - centerX) / Math.max(1, rect.width / 2);
  const dyNorm = Math.abs(clientY - centerY) / Math.max(1, rect.height / 2);
  return dyNorm > dxNorm ? clientY > centerY : clientX > centerX;
}

/** Resolves immediate insertion side when grouping is unavailable (e.g. inside Shelves or Series). */
export function getNonGroupingInsertionAfterTarget(
  rect: ItemLayoutRect,
  clientX: number,
  clientY: number,
  columnCount: number,
): boolean | null {
  const horizontalDeadZone = Math.max(12, Math.min(24, rect.width * 0.1));
  const verticalDeadZone = Math.max(12, Math.min(28, rect.height * 0.08));
  if (columnCount > 1 && clientY < rect.top - verticalDeadZone) return false;
  if (columnCount > 1 && clientY > rect.bottom + verticalDeadZone) return true;
  if (columnCount > 1) {
    const horizontalOffset = clientX - (rect.left + rect.width / 2);
    if (Math.abs(horizontalOffset) <= horizontalDeadZone) return null;
    return horizontalOffset > 0;
  }
  const verticalOffset = clientY - (rect.top + rect.height / 2);
  if (Math.abs(verticalOffset) <= verticalDeadZone) return null;
  return verticalOffset > 0;
}

/** Computes Muuri-style area intersection ratios and normalized center proximity between two rects. */
export function getOverlapMetrics(
  draggedRect: ItemLayoutRect,
  targetRect: ItemLayoutRect,
  columnCount = 4,
): OverlapMetrics {
  const overlapWidth = Math.max(0, Math.min(draggedRect.right, targetRect.right) - Math.max(draggedRect.left, targetRect.left));
  const overlapHeight = Math.max(0, Math.min(draggedRect.bottom, targetRect.bottom) - Math.max(draggedRect.top, targetRect.top));
  const intersectionArea = overlapWidth * overlapHeight;
  const draggedArea = Math.max(0, draggedRect.width) * Math.max(0, draggedRect.height);
  const targetArea = Math.max(0, targetRect.width) * Math.max(0, targetRect.height);

  const draggedCenter = getRectCenter(draggedRect);
  const targetCenter = getRectCenter(targetRect);
  const halfW = Math.max(1, targetRect.width / 2);
  const halfH = Math.max(1, targetRect.height / 2);
  const dyNorm = Math.abs(draggedCenter.y - targetCenter.y) / halfH;
  const dxNorm = columnCount <= 1
    ? Math.max(0, (Math.abs(draggedCenter.x - targetCenter.x) / halfW) - 0.5)
    : Math.abs(draggedCenter.x - targetCenter.x) / halfW;

  return {
    intersectionArea,
    draggedOverlapRatio: draggedArea > 0 ? intersectionArea / draggedArea : 0,
    targetOverlapRatio: targetArea > 0 ? intersectionArea / targetArea : 0,
    normalizedCenterDistance: Math.hypot(dxNorm, dyNorm),
  };
}

function pointDistanceToRect(rect: ItemLayoutRect, point: DragPoint): number {
  const dx = Math.max(rect.left - point.x, 0, point.x - rect.right);
  const dy = Math.max(rect.top - point.y, 0, point.y - rect.bottom);
  return Math.hypot(dx, dy);
}

/**
 * Selects the primary target candidate against scaled visual bounds using direct
 * visual containment first, falling back to nearest-gap distance and cover overlap.
 */
export function selectPrimaryDragTarget(
  candidates: readonly DragTargetCandidate[],
  pointer: DragPoint,
  draggedPreviewRect: ItemLayoutRect,
  columnCount: number,
  lockedTargetId: string | null = null,
  thresholds?: Partial<DragThresholds>,
  surroundingScale?: number,
): {
  candidate: DragTargetCandidate;
  visualRect: ItemLayoutRect;
  pointerInsideVisual: boolean;
  overlap: OverlapMetrics;
} | null {
  if (candidates.length === 0) return null;
  const resolved = resolveDragThresholds(thresholds);
  const scale = surroundingScale ?? resolved.surroundingItemScale;

  for (const candidate of candidates) {
    const visualRect = getScaledLayoutRect(candidate.rect, scale);
    if (isPointInsideRect(visualRect, pointer.x, pointer.y)) {
      return {
        candidate,
        visualRect,
        pointerInsideVisual: true,
        overlap: getOverlapMetrics(draggedPreviewRect, visualRect, columnCount),
      };
    }
  }

  let bestCandidate: DragTargetCandidate | null = null;
  let bestVisualRect: ItemLayoutRect | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestOverlap: OverlapMetrics = EMPTY_OVERLAP;

  for (const candidate of candidates) {
    const visualRect = getScaledLayoutRect(candidate.rect, scale);
    const distance = pointDistanceToRect(visualRect, pointer);
    const overlap = getOverlapMetrics(draggedPreviewRect, visualRect, columnCount);
    const overlapBonus = distance <= resolved.slotCaptureMarginPx
      ? overlap.draggedOverlapRatio * resolved.slotCaptureMarginPx * 0.5
      : 0;
    const lockBonus = candidate.id === lockedTargetId && distance <= resolved.slotCaptureMarginPx
      ? resolved.targetLockHysteresisPx
      : 0;
    const effectiveScore = distance - overlapBonus - lockBonus;

    if (effectiveScore < bestScore) {
      bestScore = effectiveScore;
      bestCandidate = candidate;
      bestVisualRect = visualRect;
      bestOverlap = overlap;
    }
  }

  return bestCandidate && bestVisualRect
    ? {
        candidate: bestCandidate,
        visualRect: bestVisualRect,
        pointerInsideVisual: false,
        overlap: bestOverlap,
      }
    : null;
}

/**
 * Classifies pointer and dragged-cover geometry against the scaled visual card
 * boundaries and resulting visible insertion gaps.
 */
export function classifySpatialDragHit(input: SpatialDragHitInput): SpatialDragHit {
  const resolved = resolveDragThresholds(input.thresholds);
  if (!input.containerRect || !isPointInsideRect(input.containerRect, input.pointer.x, input.pointer.y)) {
    return {
      zone: 'outside-container',
      targetId: null,
      afterTarget: null,
      pointerInsideTarget: false,
      coverOverlap: EMPTY_OVERLAP,
    };
  }

  const scale = input.surroundingScale ?? resolved.surroundingItemScale;
  const selection = selectPrimaryDragTarget(
    input.candidates,
    input.pointer,
    input.draggedPreviewRect,
    input.columnCount,
    input.lockedTargetId ?? null,
    resolved,
    scale,
  );
  if (!selection) {
    return {
      zone: 'outside-container',
      targetId: null,
      afterTarget: null,
      pointerInsideTarget: false,
      coverOverlap: EMPTY_OVERLAP,
    };
  }

  const { candidate, visualRect, pointerInsideVisual, overlap } = selection;

  if (candidate.groupingEligible) {
    const isLocked = input.lockedTargetId === candidate.id;
    const maxCenterDistance = resolved.groupingMaxCenterDistanceRatio +
      (isLocked ? resolved.groupingLockedDistanceBonus : 0);
    const hasSubstantialOverlap =
      overlap.draggedOverlapRatio >= resolved.groupingMinCoverOverlapRatio ||
      (overlap.targetOverlapRatio >= resolved.groupingMinCoverOverlapRatio && overlap.draggedOverlapRatio >= 0.45);

    if (input.columnCount <= 1) {
      const targetCenterY = visualRect.top + visualRect.height / 2;
      const previewCenterY = getRectCenter(input.draggedPreviewRect).y;
      const verticalCenterDistance = Math.abs(previewCenterY - targetCenterY) / Math.max(1, visualRect.height / 2);
      const hysteresisX = isLocked ? resolved.groupingHysteresisPx : 0;
      const horizontallyOverRow =
        input.pointer.x >= visualRect.left - hysteresisX &&
        input.pointer.x <= visualRect.right + hysteresisX;

      if (horizontallyOverRow && hasSubstantialOverlap && verticalCenterDistance <= maxCenterDistance) {
        return {
          zone: 'grouping-target',
          targetId: candidate.id,
          afterTarget: null,
          pointerInsideTarget: pointerInsideVisual,
          coverOverlap: overlap,
        };
      }

      const withinRowWidth = input.pointer.x >= candidate.rect.left && input.pointer.x <= candidate.rect.right;
      if (!withinRowWidth) {
        return {
          zone: 'neutral-dead-zone',
          targetId: candidate.id,
          afterTarget: null,
          pointerInsideTarget: false,
          coverOverlap: overlap,
        };
      }
      if (input.pointer.y < candidate.rect.top || (input.pointer.y <= candidate.rect.bottom && previewCenterY < targetCenterY)) {
        return {
          zone: 'reorder-slot',
          targetId: candidate.id,
          afterTarget: false,
          pointerInsideTarget: pointerInsideVisual,
          coverOverlap: overlap,
        };
      }
      if (input.pointer.y > candidate.rect.bottom || previewCenterY > targetCenterY) {
        return {
          zone: 'reorder-slot',
          targetId: candidate.id,
          afterTarget: true,
          pointerInsideTarget: pointerInsideVisual,
          coverOverlap: overlap,
        };
      }
      return {
        zone: 'neutral-dead-zone',
        targetId: candidate.id,
        afterTarget: null,
        pointerInsideTarget: false,
        coverOverlap: overlap,
      };
    }

    const coverAlignedGrouping =
      hasSubstantialOverlap &&
      overlap.normalizedCenterDistance <= maxCenterDistance;

    if (coverAlignedGrouping) {
      return {
        zone: 'grouping-target',
        targetId: candidate.id,
        afterTarget: null,
        pointerInsideTarget: pointerInsideVisual,
        coverOverlap: overlap,
      };
    }

    const afterTarget = getEdgeInsertionAfterTarget(visualRect, input.pointer.x, input.pointer.y, input.columnCount);
    if (afterTarget === null) {
      return {
        zone: 'neutral-dead-zone',
        targetId: candidate.id,
        afterTarget: null,
        pointerInsideTarget: false,
        coverOverlap: overlap,
      };
    }
    return {
      zone: 'reorder-slot',
      targetId: candidate.id,
      afterTarget,
      pointerInsideTarget: false,
      coverOverlap: overlap,
    };
  }

  const afterTarget = getNonGroupingInsertionAfterTarget(candidate.rect, input.pointer.x, input.pointer.y, input.columnCount);
  if (afterTarget === null) {
    return {
      zone: 'neutral-dead-zone',
      targetId: candidate.id,
      afterTarget: null,
      pointerInsideTarget: pointerInsideVisual,
      coverOverlap: overlap,
    };
  }

  return {
    zone: 'reorder-slot',
    targetId: candidate.id,
    afterTarget,
    pointerInsideTarget: pointerInsideVisual,
    coverOverlap: overlap,
  };
}
