/**
 * Drag interaction helpers for AutomationLaneRow.
 * Each function handles one interaction mode and uses startMouseDrag
 * to manage global listener teardown.
 */
import { type MouseEvent as ReactMouseEvent } from 'react';

import { automationStore } from '#/modules/Automation/stores';
import {
    updateAutomationPoint,
    setAutomationPointCurve,
    beginDrawSession,
    paintDrawPoint,
    endDrawSession,
    cancelDrawSession,
    selectPointsInRange,
    insertAutomationLanePoints,
} from '#/modules/Automation/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { resolveAutomationCurveSplit } from '#/utils/resolveAutomationCurveSplit';

import { type AutomationLane, type AutomationCurveType } from '../../models/AutomationViewTypes';

import { pointsSharingCurveEdit, pushPointShapeUndo, writePointShapes } from './automationPointShapeUndo';
import { startMouseDrag } from './mouseDrag';
import { refuseLinkedAutomationLaneEdit } from './refuseLinkedAutomationLaneEdit';

type SetStateFn<State> = (updater: State | ((prev: State) => State)) => void;

type CoordFns = {
    getRect: () => DOMRect | undefined;
    xToBeat: (x: number) => number;
    yToValue: (y: number) => number;
};

/** No drag started (bad rect, click landed on a child control, …) — nothing for a caller to cancel. */
const noopCancel = (): void => undefined;

/** Cancel handle for an in-flight drag, so an owning component can tear it down on unmount. */
export type DragCancel = () => void;

// ── Draw mode ────────────────────────────────────────────────────────────────

export const onDrawMouseDown = (
    event: ReactMouseEvent,
    lane: AutomationLane,
    snapValue: number,
    coords: CoordFns
): DragCancel => {
    const rect = coords.getRect();
    if (!rect) {
        return noopCancel;
    }
    if (refuseLinkedAutomationLaneEdit(lane.id)) {
        return noopCancel;
    }
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (!beginDrawSession(lane.id, snapValue, event.shiftKey)) {
        return noopCancel;
    }
    paintDrawPoint(Math.max(0, coords.xToBeat(x)), coords.yToValue(y));
    return startMouseDrag(
        (me) => {
            paintDrawPoint(Math.max(0, coords.xToBeat(me.clientX - rect.left)), coords.yToValue(me.clientY - rect.top));
        },
        () => {
            endDrawSession();
        },
        () => {
            cancelDrawSession();
        }
    );
};

// ── Point insertion ──────────────────────────────────────────────────────────

/**
 * Request an exact keyboard split only where the displayed curve can be split.
 * The handler samples the committed curve once earlier edits have settled.
 */
export const insertAutomationPointPreservingShape = (laneId: string, beat: number): boolean => {
    if (refuseLinkedAutomationLaneEdit(laneId)) {
        return false;
    }
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (lane === undefined || resolveAutomationCurveSplit(lane.points, beat) === undefined) {
        return false;
    }
    void insertAutomationLanePoints(lane, { kind: 'split', beat });
    return true;
};

// ── Rubber-band selection ────────────────────────────────────────────────────

export const onRubberBandStart = (
    event: ReactMouseEvent,
    lane: AutomationLane,
    setRubberBand: SetStateFn<{ x1: number; y1: number; x2: number; y2: number } | null>,
    setSelectedPoints: SetStateFn<number[]>,
    coords: CoordFns
): DragCancel => {
    const isOnPoint = (event.target as Element).closest('[data-auto-point]');
    const isOnTension = (event.target as Element).closest('[data-tension-handle]');
    if (isOnPoint || isOnTension) {
        return noopCancel;
    }
    const rect = coords.getRect();
    if (!rect) {
        return noopCancel;
    }
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const isShift = event.shiftKey;

    if (!isShift) {
        setSelectedPoints([]);
    }
    setRubberBand({ x1: x, y1: y, x2: x, y2: y });

    return startMouseDrag(
        (me) => {
            setRubberBand((prev) => {
                if (!prev) {
                    return null;
                }
                return { ...prev, x2: me.clientX - rect.left, y2: me.clientY - rect.top };
            });
        },
        (me) => {
            const mx = me.clientX - rect.left;
            const my = me.clientY - rect.top;
            const hasDragged = Math.abs(mx - x) > 4 || Math.abs(my - y) > 4;
            if (hasDragged) {
                const found = selectPointsInRange(
                    lane.id,
                    coords.xToBeat(Math.min(x, mx)),
                    coords.xToBeat(Math.max(x, mx)),
                    coords.yToValue(Math.max(y, my)),
                    coords.yToValue(Math.min(y, my))
                );
                if (isShift) {
                    setSelectedPoints((prev) => {
                        const set = new Set(prev);
                        for (const beat of found) {
                            if (set.has(beat)) {
                                set.delete(beat);
                            } else {
                                set.add(beat);
                            }
                        }
                        return [...set];
                    });
                } else {
                    setSelectedPoints(found);
                }
            } else if (!isShift && !refuseLinkedAutomationLaneEdit(lane.id)) {
                void insertAutomationLanePoints(lane, {
                    kind: 'point',
                    point: {
                        beat: Math.max(0, coords.xToBeat(x)),
                        value: coords.yToValue(y),
                        curve: 'linear',
                        tension: 0,
                    },
                });
            }
            setRubberBand(null);
        },
        () => {
            // Nothing was ever committed to the store during this gesture — the
            // point-add and range-selection both happen at mouseup, never in
            // `onMove` — so cancel only has to drop the rectangle's local state.
            setRubberBand(null);
        }
    );
};

// ── Tension handle drag ───────────────────────────────────────────────────────

export const onTensionMouseDown = (
    pointBeat: number,
    event: ReactMouseEvent,
    lane: AutomationLane,
    setTensionDrag: SetStateFn<{ beat: number; initialTension: number } | null>
): DragCancel => {
    event.stopPropagation();
    const point = lane.points.find((param) => param.beat === pointBeat);
    if (!point) {
        return noopCancel;
    }
    if (refuseLinkedAutomationLaneEdit(lane.id)) {
        return noopCancel;
    }
    const initialTension = point.tension ?? 0;
    const pointsBefore = pointsSharingCurveEdit(lane.points, pointBeat);
    let currentTension = initialTension;
    setTensionDrag({ beat: pointBeat, initialTension });
    const startY = event.clientY;
    return startMouseDrag(
        (me) => {
            currentTension = Math.max(-1, Math.min(1, initialTension + (me.clientY - startY) / 100));
            setAutomationPointCurve(lane.id, pointBeat, point.curve, currentTension);
        },
        () => {
            setTensionDrag(null);
            if (currentTension === initialTension) {
                writePointShapes(lane.id, pointsBefore);
                return;
            }
            pushPointShapeUndo('Change automation tension', lane.id, pointsBefore);
        },
        () => {
            // `onMove` already wrote every intermediate tension straight to the
            // store (there is no separate commit step), so cancel must put each
            // point's shape back the way it was, not just drop local UI state.
            writePointShapes(lane.id, pointsBefore);
            setTensionDrag(null);
        }
    );
};

// ── Breakpoint drag ───────────────────────────────────────────────────────────

type PointMoveUndoInput = {
    laneId: string;
    origBeat: number;
    origValue: number;
    currentBeat: number;
    capturedId: string | undefined;
    selectedPoints: readonly number[];
    setSelectedPoints: SetStateFn<number[]>;
};

/** The beats a point move put into the selection and took out of it, so undo can reverse just those. */
type SelectionChange = { added: number | null; removed: number | null };

type SelectionChangeInput = {
    laneId: string;
    fromBeat: number;
    toBeat: number;
    selectedPoints: readonly number[];
};

/** The selection holds beats, so a selected point that changes beat takes its selection with it. */
function readSelectionChange({ laneId, fromBeat, toBeat, selectedPoints }: SelectionChangeInput): SelectionChange {
    const change: SelectionChange = { added: null, removed: null };
    if (!selectedPoints.includes(fromBeat)) {
        return change;
    }
    if (!selectedPoints.includes(toBeat)) {
        change.added = toBeat;
    }
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (lane?.points.some((point) => point.beat === fromBeat) !== true) {
        change.removed = fromBeat;
    }
    return change;
}

/** Changes nothing when the beat the point is leaving has been deselected, so a cleared selection stays clear. */
function changeSelection(
    setSelectedPoints: SetStateFn<number[]>,
    leavingBeat: number,
    { added, removed }: SelectionChange
): void {
    setSelectedPoints((selected) => {
        if (!selected.includes(leavingBeat)) {
            return selected;
        }
        const kept = selected.filter((beat) => beat !== removed);
        if (added === null || kept.includes(added)) {
            return kept;
        }
        return [...kept, added];
    });
}

function pushPointMoveUndo({
    laneId,
    origBeat,
    origValue,
    currentBeat,
    capturedId,
    selectedPoints,
    setSelectedPoints,
}: PointMoveUndoInput): void {
    const finalLane = automationStore.value?.lanes.find((length) => length.id === laneId);
    // Identified gestures keep their original target across crossings and
    // same-beat neighbors. Legacy points have only a unique exact beat.
    const finalCandidates = finalLane?.points.filter((point) => {
        if (capturedId !== undefined) {
            return point.id === capturedId;
        }
        return point.beat === currentBeat;
    });
    const finalPoint = finalCandidates?.length === 1 ? finalCandidates[0] : undefined;
    const hasMoved = finalPoint !== undefined && (finalPoint.beat !== origBeat || finalPoint.value !== origValue);
    if (!hasMoved || refuseLinkedAutomationLaneEdit(laneId)) {
        return;
    }

    const finalBeat = finalPoint.beat;
    const finalValue = finalPoint.value;
    const selectionChange = readSelectionChange({ laneId, fromBeat: origBeat, toBeat: finalBeat, selectedPoints });
    changeSelection(setSelectedPoints, origBeat, selectionChange);
    pushUndoEntry(
        'Move automation point',
        () => {
            if (refuseLinkedAutomationLaneEdit(laneId)) {
                return;
            }
            if (updateAutomationPoint(laneId, finalBeat, origValue, origBeat, capturedId)) {
                const { added, removed } = selectionChange;
                changeSelection(setSelectedPoints, finalBeat, { added: removed, removed: added });
            }
        },
        () => {
            if (refuseLinkedAutomationLaneEdit(laneId)) {
                return;
            }
            if (updateAutomationPoint(laneId, origBeat, finalValue, finalBeat, capturedId)) {
                changeSelection(setSelectedPoints, origBeat, selectionChange);
            }
        }
    );
}

export const onPointMouseDown = (
    pointBeat: number,
    event: ReactMouseEvent,
    lane: AutomationLane,
    setDragPointBeat: SetStateFn<number | null>,
    setSelectedPoints: SetStateFn<number[]>,
    coords: CoordFns,
    pointId?: string,
    selectedPoints: readonly number[] = []
): DragCancel => {
    event.stopPropagation();
    const rect = coords.getRect();
    if (!rect) {
        return noopCancel;
    }

    if (event.shiftKey) {
        setSelectedPoints((prev) =>
            prev.includes(pointBeat) ? prev.filter((b) => b !== pointBeat) : [...prev, pointBeat]
        );
        return noopCancel;
    }
    if (refuseLinkedAutomationLaneEdit(lane.id)) {
        return noopCancel;
    }

    const candidates = lane.points.filter((point) => {
        if (pointId !== undefined) {
            return pointId.length > 0 && point.id === pointId;
        }
        return Math.abs(point.beat - pointBeat) < 0.05;
    });
    if (candidates.length !== 1) {
        return noopCancel;
    }
    const origPoint = candidates[0];
    if (!origPoint) {
        return noopCancel;
    }
    const capturedId = origPoint.id;
    const origBeat = origPoint.beat;
    const origValue = origPoint.value;
    let currentBeat = origBeat;
    setDragPointBeat(origBeat);

    return startMouseDrag(
        (me) => {
            let newBeat = Math.max(0, coords.xToBeat(me.clientX - rect.left));
            let newValue = coords.yToValue(me.clientY - rect.top);
            if (me.shiftKey) {
                const dx = Math.abs(newBeat - origBeat);
                const dy = Math.abs(newValue - origValue);
                if (dx > dy) {
                    newValue = origValue;
                } else {
                    newBeat = origBeat;
                }
            }
            if (!updateAutomationPoint(lane.id, currentBeat, newValue, newBeat, capturedId)) {
                return;
            }
            currentBeat = newBeat;
            setDragPointBeat(newBeat);
        },
        () => {
            setDragPointBeat(null);
            pushPointMoveUndo({
                laneId: lane.id,
                origBeat,
                origValue,
                currentBeat,
                capturedId,
                selectedPoints,
                setSelectedPoints,
            });
        },
        () => {
            // `onMove` already wrote every intermediate position straight to the
            // store, so cancel must revert the point back to where it started —
            // through the same use case a commit would use — rather than just
            // clearing local UI state. No undo entry: reverting makes this a net
            // no-op, so there is nothing for the user to undo.
            updateAutomationPoint(lane.id, currentBeat, origValue, origBeat, capturedId);
            setDragPointBeat(null);
        }
    );
};

// ── Curve select (from context menu) ─────────────────────────────────────────

export const applyCurveSelect = (laneId: string, beat: number, curve: AutomationCurveType): void => {
    if (refuseLinkedAutomationLaneEdit(laneId)) {
        return;
    }
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    const pointsBefore = pointsSharingCurveEdit(lane?.points ?? [], beat);
    // Every point on the beat is listed, changed or not, so that twins without ids still pair up in order.
    const shapes = pointsBefore.map((point) => {
        if (point.curve === curve) {
            return point;
        }
        return { ...point, curve, tension: point.tension || 0.5 };
    });
    writePointShapes(laneId, shapes);
    pushPointShapeUndo('Change automation curve', laneId, pointsBefore);
};
