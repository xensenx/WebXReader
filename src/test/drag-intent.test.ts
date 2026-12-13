import { describe, expect, it } from 'vitest';
import {
  classifySpatialDragHit,
  computePointerVelocity,
  createLayoutRect,
  getDraggedPreviewRect,
  getOverlapMetrics,
  getScaledLayoutRect,
  selectPrimaryDragTarget,
  type DragTargetCandidate,
} from '../components/library/drag-geometry';
import {
  createInitialDragIntentState,
  getScheduledIntentTimer,
  resolveDragIntentDrop,
  stepDragIntent,
  type DragIntentState,
} from '../components/library/drag-intent';
import {
  DEFAULT_DRAG_THRESHOLDS,
  GAP_INSERTION_DELAY_MS,
  GROUPING_BUBBLE_DELAY_MS,
  GROUPING_HOVER_DELAY_MS,
  resolveDragThresholds,
  SURROUNDING_ITEM_SCALE,
} from '../components/library/drag-thresholds';

const CONTAINER_RECT = createLayoutRect(0, 0, 1000, 800);

function makeGridCandidates(ineligibleIds: ReadonlySet<string> = new Set()): DragTargetCandidate[] {
  return [
    { id: 'a', rect: createLayoutRect(20, 20, 200, 300), groupingEligible: !ineligibleIds.has('a') },
    { id: 'b', rect: createLayoutRect(240, 20, 200, 300), groupingEligible: !ineligibleIds.has('b') },
    { id: 'c', rect: createLayoutRect(460, 20, 200, 300), groupingEligible: !ineligibleIds.has('c') },
    { id: 'd', rect: createLayoutRect(20, 340, 200, 300), groupingEligible: !ineligibleIds.has('d') },
    { id: 'e', rect: createLayoutRect(240, 340, 200, 300), groupingEligible: !ineligibleIds.has('e') },
  ];
}

function makeListCandidates(ineligibleIds: ReadonlySet<string> = new Set()): DragTargetCandidate[] {
  return [
    { id: 'a', rect: createLayoutRect(20, 20, 600, 120), groupingEligible: !ineligibleIds.has('a') },
    { id: 'b', rect: createLayoutRect(20, 150, 600, 120), groupingEligible: !ineligibleIds.has('b') },
    { id: 'c', rect: createLayoutRect(20, 280, 600, 120), groupingEligible: !ineligibleIds.has('c') },
  ];
}

function assertMutuallyExclusive(state: DragIntentState) {
  if (state.activeGroupingTargetId !== null) {
    expect(state.activeReorderSlot).toBeNull();
    expect(state.pendingReorderSlot).toBeNull();
    expect(state.mode).toBe('grouping-active');
  }
  if (state.activeReorderSlot !== null) {
    expect(state.groupingTargetId).toBeNull();
    expect(state.activeGroupingTargetId).toBeNull();
    expect(state.mode).toBe('reorder-active');
  }
  if (state.mode === 'grouping-pending') {
    expect(state.groupingTargetId).not.toBeNull();
    expect(state.activeGroupingTargetId).toBeNull();
    expect(state.activeReorderSlot).toBeNull();
  }
  if (state.mode === 'reorder-pending') {
    expect(state.pendingReorderSlot).not.toBeNull();
    expect(state.groupingTargetId).toBeNull();
  }
}

describe('drag-thresholds configuration', () => {
  it('exposes centralized defaults and cleanly merges partial overrides', () => {
    expect(GROUPING_HOVER_DELAY_MS).toBe(200);
    expect(GROUPING_BUBBLE_DELAY_MS).toBe(110);
    expect(GAP_INSERTION_DELAY_MS).toBe(45);
    expect(DEFAULT_DRAG_THRESHOLDS.groupingHoverDelayMs).toBe(GROUPING_HOVER_DELAY_MS);
    expect(DEFAULT_DRAG_THRESHOLDS.groupingBubbleDelayMs).toBe(GROUPING_BUBBLE_DELAY_MS);
    expect(DEFAULT_DRAG_THRESHOLDS.gapInsertionDelayMs).toBe(GAP_INSERTION_DELAY_MS);
    expect(DEFAULT_DRAG_THRESHOLDS.surroundingItemScale).toBe(SURROUNDING_ITEM_SCALE);

    const custom = resolveDragThresholds({
      groupingHoverDelayMs: 750,
      gapInsertionDelayMs: 250,
      surroundingItemScale: 0.88,
      groupingHysteresisPx: 10,
    });
    expect(custom.groupingHoverDelayMs).toBe(750);
    expect(custom.gapInsertionDelayMs).toBe(250);
    expect(custom.surroundingItemScale).toBe(0.88);
    expect(custom.groupingHysteresisPx).toBe(10);
  });
});

describe('drag-geometry scaled bounds and cover-overlap calculations', () => {
  it('computes centered 90% scaled layout bounds and velocity safely', () => {
    const slot = createLayoutRect(240, 20, 200, 300);
    const scaled = getScaledLayoutRect(slot, 0.9);
    expect(scaled).toEqual({
      left: 250,
      top: 35,
      right: 430,
      bottom: 305,
      width: 180,
      height: 270,
    });

    const p1 = { clientX: 100, clientY: 200, timestampMs: 1000 };
    const p2 = { clientX: 160, clientY: 280, timestampMs: 1100 };
    const vel = computePointerVelocity(p1, p2);
    expect(vel.speedPxPerMs).toBeCloseTo(1.0);
    expect(computePointerVelocity(null, p2).speedPxPerMs).toBe(0);
    expect(computePointerVelocity(p2, p2).speedPxPerMs).toBe(0);
    expect(computePointerVelocity(p2, p1).speedPxPerMs).toBe(0);
  });

  it('uses dragged-cover overlap and lock hysteresis to resolve ambiguous row-gap ties', () => {
    const candidates = makeGridCandidates();
    const gapPointer = { x: 340, y: 330 };
    const shiftedTowardB = createLayoutRect(240, 120, 200, 300);
    const shiftedTowardE = createLayoutRect(240, 240, 200, 300);

    expect(
      selectPrimaryDragTarget(candidates, gapPointer, shiftedTowardB, 4)?.candidate.id,
    ).toBe('b');
    expect(
      selectPrimaryDragTarget(candidates, gapPointer, shiftedTowardE, 4)?.candidate.id,
    ).toBe('e');

    const equalCover = createLayoutRect(240, 180, 200, 300);
    expect(
      selectPrimaryDragTarget(candidates, gapPointer, equalCover, 4, 'e')?.candidate.id,
    ).toBe('e');
  });

  it('aligns horizontal, upward, downward, diagonal, and list-view hits with scaled visual cards and gaps', () => {
    const grid = makeGridCandidates();

    // Visible horizontal gap between scaled 'a' [30..210] and scaled 'b' [250..430] is [210..250].
    const colGapHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 245, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(245, 170, { width: 200, height: 300 }),
      columnCount: 4,
    });
    expect(colGapHit.zone).toBe('reorder-slot');
    expect(colGapHit.targetId).toBe('b');
    expect(colGapHit.afterTarget).toBe(false);

    // Merely placing pointer inside scaled 'b' outer edge [250..430, 35..305] (where cover sits mostly over the gap)
    // must prioritize reordering rather than stealing into grouping.
    const shallowEdgeHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 265, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(265, 170, { width: 200, height: 300 }),
      columnCount: 4,
    });
    expect(shallowEdgeHit.zone).toBe('reorder-slot');
    expect(shallowEdgeHit.targetId).toBe('b');
    expect(shallowEdgeHit.afterTarget).toBe(false);

    // Substantially overlapping scaled card 'b' [250..430, 35..305] near center prioritizes grouping.
    const centeredGroupingHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 370, y: 210 },
      draggedPreviewRect: getDraggedPreviewRect(370, 210, { width: 200, height: 300 }),
      columnCount: 4,
    });
    expect(centeredGroupingHit.zone).toBe('grouping-target');
    expect(centeredGroupingHit.targetId).toBe('b');

    // Visible row gap below scaled 'a' [35..305] resolves to explicit insertion slot (not instant reflow).
    const upwardRowGapHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 120, y: 315 },
      draggedPreviewRect: getDraggedPreviewRect(120, 315, { width: 200, height: 300 }),
      columnCount: 4,
    });
    expect(upwardRowGapHit.zone).toBe('reorder-slot');
    expect(upwardRowGapHit.targetId).toBe('a');
    expect(upwardRowGapHit.afterTarget).toBe(true);

    // Explicit bottom-grab geometry (a shifted preview): grab point still in bottom gap margin (y=312 inside slot 20..320), cover centered over scaled 'b'.
    const coverAssistedHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 340, y: 312 },
      draggedPreviewRect: createLayoutRect(240, 40, 200, 300),
      columnCount: 4,
    });
    expect(coverAssistedHit.zone).toBe('grouping-target');
    expect(coverAssistedHit.targetId).toBe('b');

    // List view [20..620, 150..270] scales to [50..590, 156..264].
    const list = makeListCandidates();
    const listCenterHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: list,
      pointer: { x: 160, y: 210 },
      draggedPreviewRect: getDraggedPreviewRect(160, 210, { width: 64, height: 96 }),
      columnCount: 1,
    });
    expect(listCenterHit.zone).toBe('grouping-target');
    expect(listCenterHit.targetId).toBe('b');

    const listOverlap = getOverlapMetrics(
      getDraggedPreviewRect(160, 210, { width: 64, height: 96 }),
      getScaledLayoutRect(list[1].rect, 0.9),
      1,
    );
    expect(listOverlap.draggedOverlapRatio).toBe(1);

    // Vertical gap below scaled row b (y=267 > 264) -> reorder-slot after b.
    const listGapHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: list,
      pointer: { x: 160, y: 267 },
      draggedPreviewRect: getDraggedPreviewRect(160, 267, { width: 64, height: 96 }),
      columnCount: 1,
    });
    expect(listGapHit.zone).toBe('reorder-slot');
    expect(listGapHit.targetId).toBe('b');
    expect(listGapHit.afterTarget).toBe(true);

    const outsideScaledWidth = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: list,
      pointer: { x: 35, y: 272 },
      draggedPreviewRect: getDraggedPreviewRect(35, 272, { width: 64, height: 96 }),
      columnCount: 1,
    });
    expect(outsideScaledWidth).toMatchObject({ zone: 'reorder-slot', targetId: 'b', afterTarget: true });

    // Side margin whitespace next to row middle -> neutral-dead-zone.
    const listSideMargin = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: list,
      pointer: { x: 35, y: 210 },
      draggedPreviewRect: getDraggedPreviewRect(35, 210, { width: 64, height: 96 }),
      columnCount: 1,
    });
    expect(listSideMargin.zone).toBe('neutral-dead-zone');
  });

  it('maintains center-distance lock hysteresis on active grouping targets without stealing edge reorders', () => {
    const grid = makeGridCandidates();
    // Scaled 'b' centered at (340, 170) with halfW = 90. Unlocked offset dx = 55px (0.61 > 0.58) => reorder-slot.
    const unlockedBoundary = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 285, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(285, 170, { width: 200, height: 300 }),
      columnCount: 4,
      lockedTargetId: null,
    });
    expect(unlockedBoundary.zone).toBe('reorder-slot');

    // Locked on 'b' => +0.08 center-distance hysteresis holds at dx = 55px (0.61 <= 0.66),
    // while moving clearly toward the gap (x = 260, 0.89 > 0.66) cancels promptly into reorder-slot.
    const lockedJitter = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 285, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(285, 170, { width: 200, height: 300 }),
      columnCount: 4,
      lockedTargetId: 'b',
    });
    expect(lockedJitter.zone).toBe('grouping-target');

    const lockedExit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 260, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(260, 170, { width: 200, height: 300 }),
      columnCount: 4,
      lockedTargetId: 'b',
    });
    expect(lockedExit.zone).toBe('reorder-slot');

    // Inside a Shelf (groupingEligible = false): center falls in neutral-dead-zone, edges reorder immediately.
    const shelfItems = makeGridCandidates(new Set(['a', 'b', 'c', 'd', 'e']));
    const insideShelfCenter = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: shelfItems,
      pointer: { x: 340, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(340, 170, { width: 200, height: 300 }),
      columnCount: 4,
    });
    expect(insideShelfCenter.zone).toBe('neutral-dead-zone');
  });
});

describe('drag-intent state machine arbitration', () => {
  it('holds targets stationary while crossing visible gaps and triggers live reorder after 200ms gap hover', () => {
    const grid = makeGridCandidates();
    let state = stepDragIntent(createInitialDragIntentState(), {
      type: 'start',
      pointer: { clientX: 120, clientY: 490, timestampMs: 1000 },
    });

    // Crossing visible gap below 'a' does not trigger 0ms reorder; enters reorder-pending (200ms).
    const gapHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 180, y: 318 },
      draggedPreviewRect: getDraggedPreviewRect(180, 318, { width: 200, height: 300 }),
      columnCount: 4,
    });
    state = stepDragIntent(state, {
      type: 'move',
      pointer: { clientX: 180, clientY: 318, timestampMs: 1080 },
      hit: gapHit,
      allowsGrouping: true,
      displacesTarget: true,
    });
    expect(state.mode).toBe('reorder-pending');
    expect(getScheduledIntentTimer(state)).toMatchObject({
      kind: 'reorder',
      delayMs: GAP_INSERTION_DELAY_MS,
    });
    assertMutuallyExclusive(state);

    // Quick-dropping inside the visible gap commits reorder cleanly.
    expect(resolveDragIntentDrop(state, 1120, true)).toMatchObject({
      action: 'reorder',
      slot: { targetId: 'a', afterTarget: true },
    });

    // Hovering >= 200ms promotes to live reorder.
    const hoveredState = stepDragIntent(state, { type: 'tick', nowMs: 1280 });
    expect(hoveredState.mode).toBe('reorder-active');
    assertMutuallyExclusive(hoveredState);

    // Moving straight into 'b' center cancels reorder-pending and schedules pre-bubble at 110ms (no bubble at 0ms).
    const groupHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 340, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(340, 170, { width: 200, height: 300 }),
      columnCount: 4,
    });
    state = stepDragIntent(state, {
      type: 'move',
      pointer: { clientX: 340, clientY: 170, timestampMs: 1140 },
      hit: groupHit,
      allowsGrouping: true,
      displacesTarget: false,
    });
    expect(state.mode).toBe('grouping-pending');
    expect(state.groupingTargetId).toBe('b');
    expect(state.groupingBubbleVisible).toBe(false);
    expect(getScheduledIntentTimer(state, 1140)).toEqual({
      kind: 'grouping',
      targetId: 'b',
      milestone: 'bubble',
      delayMs: GROUPING_BUBBLE_DELAY_MS,
    });
    assertMutuallyExclusive(state);

    // At +110ms (1250ms), pending bubble appears and remaining 90ms (200ms total) is scheduled.
    state = stepDragIntent(state, { type: 'tick', nowMs: 1250 });
    expect(state.mode).toBe('grouping-pending');
    expect(state.groupingBubbleVisible).toBe(true);
    expect(getScheduledIntentTimer(state, 1250)).toEqual({
      kind: 'grouping',
      targetId: 'b',
      milestone: 'active',
      delayMs: GROUPING_HOVER_DELAY_MS - GROUPING_BUBBLE_DELAY_MS,
    });

    expect(resolveDragIntentDrop(state, 1280, true)).toEqual({ action: 'none' });
    state = stepDragIntent(state, { type: 'tick', nowMs: 1340 });
    expect(state.mode).toBe('grouping-active');
    expect(state.groupingBubbleVisible).toBe(true);
    expect(resolveDragIntentDrop(state, 1350, true)).toEqual({ action: 'group', targetId: 'b' });
  });

  it('preserves dwell continuity across equivalent adjacent gap boundaries and within the same target', () => {
    const grid = makeGridCandidates();
    let state = stepDragIntent(createInitialDragIntentState(), {
      type: 'start',
      pointer: { clientX: 600, clientY: 170, timestampMs: 1000 },
    });

    // Hovering left of midpoint between 'a' and 'b' (after 'a', index 1) starts 80ms dwell at 1020ms.
    const hitLeft = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 225, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(225, 170, { width: 200, height: 300 }),
      columnCount: 4,
    });
    state = stepDragIntent(state, {
      type: 'move',
      pointer: { clientX: 225, clientY: 170, timestampMs: 1020 },
      hit: hitLeft,
      allowsGrouping: true,
      displacesTarget: true,
      insertionIndex: 1,
    });
    expect(state.mode).toBe('reorder-pending');
    expect(state.reorderStartedAtMs).toBe(1020);

    // Wobbling past gap midpoint to 'before b' (same canonical insertionIndex = 1) must NOT reset the 45ms timer.
    const hitRight = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: grid,
      pointer: { x: 235, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(235, 170, { width: 200, height: 300 }),
      columnCount: 4,
    });
    state = stepDragIntent(state, {
      type: 'move',
      pointer: { clientX: 235, clientY: 170, timestampMs: 1040 },
      hit: hitRight,
      allowsGrouping: true,
      displacesTarget: true,
      insertionIndex: 1,
    });
    expect(state.mode).toBe('reorder-pending');
    expect(state.reorderStartedAtMs).toBe(1020);
    expect(getScheduledIntentTimer(state, 1040)?.delayMs).toBe(25);

    // At 1065ms (45ms from 1020ms, only 25ms after wobble) live reorder activates.
    state = stepDragIntent(state, { type: 'tick', nowMs: 1065 });
    expect(state.mode).toBe('reorder-active');
  });

  it('tracks target identity across list/grid transitions and keeps inside-Shelf reordering immediate', () => {
    const list = makeListCandidates();
    let state = stepDragIntent(createInitialDragIntentState(), {
      type: 'start',
      pointer: { clientX: 200, clientY: 20, timestampMs: 1000 },
    });
    const hitA = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: list,
      pointer: { x: 200, y: 80 },
      draggedPreviewRect: getDraggedPreviewRect(200, 80, { width: 64, height: 96 }),
      columnCount: 1,
    });
    state = stepDragIntent(state, {
      type: 'move',
      pointer: { clientX: 200, clientY: 80, timestampMs: 1100 },
      hit: hitA,
      allowsGrouping: true,
      displacesTarget: false,
    });
    expect(state.groupingTargetId).toBe('a');

    // Switching to 'b' resets the 200ms dwell cleanly while preserving minor-move continuity.
    const hitB = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: list,
      pointer: { x: 200, y: 210 },
      draggedPreviewRect: getDraggedPreviewRect(200, 210, { width: 64, height: 96 }),
      columnCount: 1,
    });
    state = stepDragIntent(state, {
      type: 'move',
      pointer: { clientX: 200, clientY: 210, timestampMs: 1500 },
      hit: hitB,
      allowsGrouping: true,
      displacesTarget: false,
    });
    expect(state.mode).toBe('grouping-pending');
    expect(state.groupingTargetId).toBe('b');
    expect(stepDragIntent(state, { type: 'tick', nowMs: 1640 }).mode).toBe('grouping-pending');
    expect(stepDragIntent(state, { type: 'tick', nowMs: 1700 }).mode).toBe('grouping-active');

    state = stepDragIntent(state, { type: 'target-invalidated', targetId: 'b' });
    expect(state.mode).toBe('idle');
    assertMutuallyExclusive(state);

    // Inside a Shelf (allowsGrouping = false): immediate 0ms reorder on edges/slots without delay.
    const shelfGrid = makeGridCandidates(new Set(['a', 'b', 'c', 'd', 'e']));
    let shelfState = stepDragIntent(createInitialDragIntentState(), {
      type: 'start',
      pointer: { clientX: 120, clientY: 490, timestampMs: 3000 },
    });
    const shelfReorderHit = classifySpatialDragHit({
      containerRect: CONTAINER_RECT,
      candidates: shelfGrid,
      pointer: { x: 160, y: 170 },
      draggedPreviewRect: getDraggedPreviewRect(160, 170, { width: 200, height: 300 }),
      columnCount: 4,
    });
    shelfState = stepDragIntent(shelfState, {
      type: 'move',
      pointer: { clientX: 160, clientY: 170, timestampMs: 3050 },
      hit: shelfReorderHit,
      allowsGrouping: false,
      displacesTarget: true,
    });
    expect(shelfState.mode).toBe('reorder-active');
    expect(shelfState.groupingTargetId).toBeNull();
    expect(resolveDragIntentDrop(shelfState, 3050, false)).toMatchObject({
      action: 'reorder',
      slot: { targetId: 'a', afterTarget: true },
    });

    shelfState = stepDragIntent(shelfState, { type: 'cancel' });
    expect(shelfState.mode).toBe('idle');
    assertMutuallyExclusive(shelfState);
  });
});
