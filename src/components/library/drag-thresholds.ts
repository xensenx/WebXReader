export const GROUPING_HOVER_DELAY_MS = 200;
export const GROUPING_BUBBLE_DELAY_MS = 110;
export const EDGE_INSERTION_DELAY_MS = 140;
export const GAP_INSERTION_DELAY_MS = 45;
export const SURROUNDING_ITEM_SCALE = 0.9;

export interface DragThresholds {
  /** Dwell required with substantial cover alignment before grouping activates. */
  groupingHoverDelayMs: number;
  /** Subtle delay before showing the pending grouping bubble (non-cumulative with groupingHoverDelayMs). */
  groupingBubbleDelayMs: number;
  /** Dwell required inside a visible insertion gap before live rearrangement triggers. */
  gapInsertionDelayMs: number;
  /** Legacy edge dwell constant retained for non-scaled helper compatibility. */
  edgeInsertionDelayMs: number;
  /** Visual scale applied to surrounding grid/list items while a card is lifted (0..1]. */
  surroundingItemScale: number;
  /** Minimum cover overlap fraction (0..1) over the scaled target required to acquire grouping. */
  groupingMinCoverOverlapRatio: number;
  /** Maximum normalized center distance (cover center vs scaled target center) for grouping acquisition. */
  groupingMaxCenterDistanceRatio: number;
  /** Center-distance hysteresis bonus keeping an already pending/active target stable against micro-jitter. */
  groupingLockedDistanceBonus: number;
  /** Spatial margin (px) keeping a locked grouping target stable against border jitter. */
  groupingHysteresisPx: number;
  /** Spatial margin (px) giving the locked candidate slight preference near gap midpoints. */
  targetLockHysteresisPx: number;
  /** Margin (px) beyond card edges used to associate pointer/cover proximity with nearby slots. */
  slotCaptureMarginPx: number;
}

export const DEFAULT_DRAG_THRESHOLDS: DragThresholds = {
  groupingHoverDelayMs: GROUPING_HOVER_DELAY_MS,
  groupingBubbleDelayMs: GROUPING_BUBBLE_DELAY_MS,
  gapInsertionDelayMs: GAP_INSERTION_DELAY_MS,
  edgeInsertionDelayMs: EDGE_INSERTION_DELAY_MS,
  surroundingItemScale: SURROUNDING_ITEM_SCALE,
  groupingMinCoverOverlapRatio: 0.52,
  groupingMaxCenterDistanceRatio: 0.58,
  groupingLockedDistanceBonus: 0.08,
  groupingHysteresisPx: 6,
  targetLockHysteresisPx: 10,
  slotCaptureMarginPx: 32,
};

export function resolveDragThresholds(overrides?: Partial<DragThresholds>): DragThresholds {
  if (!overrides) return DEFAULT_DRAG_THRESHOLDS;
  return { ...DEFAULT_DRAG_THRESHOLDS, ...overrides };
}
