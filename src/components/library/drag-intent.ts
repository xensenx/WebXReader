import {
  computePointerVelocity,
  type PointerSample,
  type PointerVelocity,
  type SpatialDragHit,
} from './drag-geometry';
import { resolveDragThresholds, type DragThresholds } from './drag-thresholds';

export type DragIntentMode =
  | 'idle'
  | 'grouping-pending'
  | 'grouping-active'
  | 'reorder-pending'
  | 'reorder-active';

export interface ReorderSlot {
  targetId: string;
  afterTarget: boolean;
  displacesTarget: boolean;
  /** Canonical index in current order so equivalent adjacent gap sides ('after A' / 'before B') share dwell. */
  insertionIndex?: number;
}

export interface DragIntentState {
  mode: DragIntentMode;
  groupingTargetId: string | null;
  groupingBubbleVisible: boolean;
  activeGroupingTargetId: string | null;
  groupingStartedAtMs: number | null;
  pendingReorderSlot: ReorderSlot | null;
  reorderStartedAtMs: number | null;
  activeReorderSlot: ReorderSlot | null;
  requiredDelayMs: number;
  lastPointerSample: PointerSample | null;
  lastVelocity: PointerVelocity;
}

export type DragIntentEvent =
  | { type: 'start'; pointer: PointerSample }
  | {
      type: 'move';
      pointer: PointerSample;
      hit: SpatialDragHit;
      allowsGrouping: boolean;
      displacesTarget: boolean;
      insertionIndex?: number;
    }
  | { type: 'tick'; nowMs: number }
  | { type: 'target-invalidated'; targetId: string }
  | { type: 'cancel' };

export type DragDropResolution =
  | { action: 'group'; targetId: string }
  | { action: 'reorder'; slot: ReorderSlot }
  | { action: 'none' };

export type ScheduledIntentTimer =
  | { kind: 'grouping'; targetId: string; milestone: 'bubble' | 'active'; delayMs: number }
  | { kind: 'reorder'; slot: ReorderSlot; delayMs: number }
  | null;

const ZERO_VELOCITY: PointerVelocity = {
  vx: 0,
  vy: 0,
  speedPxPerMs: 0,
  dx: 0,
  dy: 0,
  dtMs: 0,
};

export function createInitialDragIntentState(pointer: PointerSample | null = null): DragIntentState {
  return {
    mode: 'idle',
    groupingTargetId: null,
    groupingBubbleVisible: false,
    activeGroupingTargetId: null,
    groupingStartedAtMs: null,
    pendingReorderSlot: null,
    reorderStartedAtMs: null,
    activeReorderSlot: null,
    requiredDelayMs: 0,
    lastPointerSample: pointer,
    lastVelocity: ZERO_VELOCITY,
  };
}

function sameReorderSlot(left: ReorderSlot | null, right: ReorderSlot | null): boolean {
  if (!left || !right) return false;
  if (left.insertionIndex !== undefined && right.insertionIndex !== undefined) {
    return left.insertionIndex === right.insertionIndex;
  }
  return left.targetId === right.targetId && left.afterTarget === right.afterTarget;
}

function toIdleKeepingSample(pointer: PointerSample, velocity: PointerVelocity): DragIntentState {
  return {
    mode: 'idle',
    groupingTargetId: null,
    groupingBubbleVisible: false,
    activeGroupingTargetId: null,
    groupingStartedAtMs: null,
    pendingReorderSlot: null,
    reorderStartedAtMs: null,
    activeReorderSlot: null,
    requiredDelayMs: 0,
    lastPointerSample: pointer,
    lastVelocity: velocity,
  };
}

function resolveGroupingMove(
  state: DragIntentState,
  pointer: PointerSample,
  velocity: PointerVelocity,
  targetId: string,
  thresholds: DragThresholds,
): DragIntentState {
  if (state.mode === 'grouping-active' && state.groupingTargetId === targetId) {
    return {
      mode: 'grouping-active',
      groupingTargetId: targetId,
      groupingBubbleVisible: true,
      activeGroupingTargetId: targetId,
      groupingStartedAtMs: state.groupingStartedAtMs ?? pointer.timestampMs,
      pendingReorderSlot: null,
      reorderStartedAtMs: null,
      activeReorderSlot: null,
      requiredDelayMs: thresholds.groupingHoverDelayMs,
      lastPointerSample: pointer,
      lastVelocity: velocity,
    };
  }

  const continuingTarget = state.mode === 'grouping-pending' && state.groupingTargetId === targetId;
  const startedAtMs = continuingTarget && state.groupingStartedAtMs !== null
    ? state.groupingStartedAtMs
    : pointer.timestampMs;
  const elapsed = pointer.timestampMs - startedAtMs;
  const active = elapsed >= thresholds.groupingHoverDelayMs;
  const bubbleVisible =
    active ||
    (continuingTarget && state.groupingBubbleVisible) ||
    elapsed >= thresholds.groupingBubbleDelayMs;

  return {
    mode: active ? 'grouping-active' : 'grouping-pending',
    groupingTargetId: targetId,
    groupingBubbleVisible: bubbleVisible,
    activeGroupingTargetId: active ? targetId : null,
    groupingStartedAtMs: startedAtMs,
    pendingReorderSlot: null,
    reorderStartedAtMs: null,
    activeReorderSlot: null,
    requiredDelayMs: thresholds.groupingHoverDelayMs,
    lastPointerSample: pointer,
    lastVelocity: velocity,
  };
}

function resolveReorderMove(
  state: DragIntentState,
  pointer: PointerSample,
  velocity: PointerVelocity,
  hit: SpatialDragHit,
  allowsGrouping: boolean,
  displacesTarget: boolean,
  insertionIndex: number | undefined,
  thresholds: DragThresholds,
): DragIntentState {
  if (
    hit.zone === 'outside-container' ||
    hit.zone === 'neutral-dead-zone' ||
    !hit.targetId ||
    hit.afterTarget === null
  ) {
    return toIdleKeepingSample(pointer, velocity);
  }

  const nextSlot: ReorderSlot = {
    targetId: hit.targetId,
    afterTarget: hit.afterTarget,
    displacesTarget,
    insertionIndex,
  };

  // Non-grouping contexts (inside Shelves, dragging a Shelf, Series) and zero-displacement
  // slots apply immediately without an insertion hover delay.
  const requiredDelayMs = allowsGrouping && displacesTarget ? thresholds.gapInsertionDelayMs : 0;
  if (requiredDelayMs <= 0) {
    return {
      mode: 'reorder-active',
      groupingTargetId: null,
      groupingBubbleVisible: false,
      activeGroupingTargetId: null,
      groupingStartedAtMs: null,
      pendingReorderSlot: null,
      reorderStartedAtMs: null,
      activeReorderSlot: nextSlot,
      requiredDelayMs: 0,
      lastPointerSample: pointer,
      lastVelocity: velocity,
    };
  }

  if (state.mode === 'reorder-active' && sameReorderSlot(state.activeReorderSlot, nextSlot)) {
    return {
      ...state,
      lastPointerSample: pointer,
      lastVelocity: velocity,
    };
  }

  const startedAtMs =
    state.mode === 'reorder-pending' &&
    sameReorderSlot(state.pendingReorderSlot, nextSlot) &&
    state.reorderStartedAtMs !== null
      ? state.reorderStartedAtMs
      : pointer.timestampMs;

  if (pointer.timestampMs - startedAtMs >= requiredDelayMs) {
    return {
      mode: 'reorder-active',
      groupingTargetId: null,
      groupingBubbleVisible: false,
      activeGroupingTargetId: null,
      groupingStartedAtMs: null,
      pendingReorderSlot: null,
      reorderStartedAtMs: null,
      activeReorderSlot: nextSlot,
      requiredDelayMs,
      lastPointerSample: pointer,
      lastVelocity: velocity,
    };
  }

  return {
    mode: 'reorder-pending',
    groupingTargetId: null,
    groupingBubbleVisible: false,
    activeGroupingTargetId: null,
    groupingStartedAtMs: null,
    pendingReorderSlot: nextSlot,
    reorderStartedAtMs: startedAtMs,
    activeReorderSlot: null,
    requiredDelayMs,
    lastPointerSample: pointer,
    lastVelocity: velocity,
  };
}

/**
 * Pure intent-arbitration reducer driven by cover alignment and visible insertion
 * gaps, keeping grouping and reordering mutually exclusive with stable target identity.
 */
export function stepDragIntent(
  state: DragIntentState,
  event: DragIntentEvent,
  thresholdOverrides?: Partial<DragThresholds>,
): DragIntentState {
  const thresholds = resolveDragThresholds(thresholdOverrides);

  switch (event.type) {
    case 'start':
      return createInitialDragIntentState(event.pointer);
    case 'cancel':
      return createInitialDragIntentState(null);
    case 'target-invalidated': {
      const touchesGrouping = state.groupingTargetId === event.targetId;
      const touchesReorder =
        state.pendingReorderSlot?.targetId === event.targetId ||
        state.activeReorderSlot?.targetId === event.targetId;
      if (!touchesGrouping && !touchesReorder) return state;
      return {
        ...createInitialDragIntentState(state.lastPointerSample),
        lastVelocity: state.lastVelocity,
      };
    }
    case 'tick': {
      if (state.mode === 'grouping-pending' && state.groupingTargetId && state.groupingStartedAtMs !== null) {
        const elapsed = event.nowMs - state.groupingStartedAtMs;
        if (elapsed >= state.requiredDelayMs) {
          return {
            ...state,
            mode: 'grouping-active',
            groupingBubbleVisible: true,
            activeGroupingTargetId: state.groupingTargetId,
            pendingReorderSlot: null,
            reorderStartedAtMs: null,
            activeReorderSlot: null,
          };
        }
        if (!state.groupingBubbleVisible && elapsed >= thresholds.groupingBubbleDelayMs) {
          return {
            ...state,
            groupingBubbleVisible: true,
          };
        }
        return state;
      }
      if (state.mode === 'reorder-pending' && state.pendingReorderSlot && state.reorderStartedAtMs !== null) {
        if (event.nowMs - state.reorderStartedAtMs < state.requiredDelayMs) return state;
        return {
          ...state,
          mode: 'reorder-active',
          activeReorderSlot: state.pendingReorderSlot,
          pendingReorderSlot: null,
          reorderStartedAtMs: null,
        };
      }
      return state;
    }
    case 'move': {
      const velocity = computePointerVelocity(state.lastPointerSample, event.pointer);
      if (event.hit.zone === 'grouping-target' && event.hit.targetId && event.allowsGrouping) {
        return resolveGroupingMove(state, event.pointer, velocity, event.hit.targetId, thresholds);
      }
      return resolveReorderMove(
        state,
        event.pointer,
        velocity,
        event.hit,
        event.allowsGrouping,
        event.displacesTarget,
        event.insertionIndex,
        thresholds,
      );
    }
  }
}

/** Returns the next timer milestone required for the current pending state, or null if none is needed. */
export function getScheduledIntentTimer(
  state: DragIntentState,
  nowMs?: number,
  thresholdOverrides?: Partial<DragThresholds>,
): ScheduledIntentTimer {
  const thresholds = resolveDragThresholds(thresholdOverrides);
  if (state.mode === 'grouping-pending' && state.groupingTargetId) {
    const elapsed = nowMs !== undefined && state.groupingStartedAtMs !== null
      ? Math.max(0, nowMs - state.groupingStartedAtMs)
      : 0;
    const waitForBubble = !state.groupingBubbleVisible && thresholds.groupingBubbleDelayMs < state.requiredDelayMs;
    const targetElapsed = waitForBubble ? thresholds.groupingBubbleDelayMs : state.requiredDelayMs;
    return {
      kind: 'grouping',
      targetId: state.groupingTargetId,
      milestone: waitForBubble ? 'bubble' : 'active',
      delayMs: Math.max(0, targetElapsed - elapsed),
    };
  }
  if (state.mode === 'reorder-pending' && state.pendingReorderSlot) {
    const elapsed = nowMs !== undefined && state.reorderStartedAtMs !== null
      ? Math.max(0, nowMs - state.reorderStartedAtMs)
      : 0;
    return {
      kind: 'reorder',
      slot: state.pendingReorderSlot,
      delayMs: Math.max(0, state.requiredDelayMs - elapsed),
    };
  }
  return null;
}

/** Resolves the committed action when the user releases the pointer, preserving quick-drop slots. */
export function resolveDragIntentDrop(
  state: DragIntentState,
  nowMs: number,
  allowsGrouping: boolean,
  thresholdOverrides?: Partial<DragThresholds>,
): DragDropResolution {
  const settledState = stepDragIntent(state, { type: 'tick', nowMs }, thresholdOverrides);
  if (allowsGrouping && settledState.mode === 'grouping-active' && settledState.activeGroupingTargetId) {
    return { action: 'group', targetId: settledState.activeGroupingTargetId };
  }
  if (settledState.mode === 'reorder-active' && settledState.activeReorderSlot) {
    return { action: 'reorder', slot: settledState.activeReorderSlot };
  }
  if (settledState.mode === 'reorder-pending' && settledState.pendingReorderSlot) {
    return { action: 'reorder', slot: settledState.pendingReorderSlot };
  }
  return { action: 'none' };
}
