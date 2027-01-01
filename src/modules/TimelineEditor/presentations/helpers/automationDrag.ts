/**
 * Drag interaction helpers for AutomationLaneRow.
 * Each function handles one interaction mode and uses startMouseDrag
 * to manage global listener teardown.
 */
import { type MouseEvent as ReactMouseEvent } from 'react';

import { automationStore } from '#/modules/Automation/stores';
import {
    updateAutomationPoint,
    setAutomationPointTension,
    startAutomationPointDrag,
    capturePendingGainRecordingFlush,
    flushPendingGainRecordingHistory,
    beginDrawSession,
    paintDrawPoint,
    endDrawSession,
    cancelDrawSession,
    selectPointsInRange,
    insertAutomationLanePoints,
} from '#/modules/Automation/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { resolveAutomationCurveSplit } from '#/utils/resolveAutomationCurveSplit';

import { type AutomationLane, type AutomationCurveType, type AutomationPoint } from '../../models/AutomationViewTypes';

import { pointsSharingCurveEdit, pushPointShapeUndo, writePointShapes } from './automationPointShapeUndo';
import { keepUnchangedSelection } from './keepUnchangedSelection';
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
        setSelectedPoints((prev) => keepUnchangedSelection(prev, []));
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
                        if (found.length === 0) {
                            return prev;
                        }
                        const set = new Set(prev);
                        for (const beat of found) {
                            if (set.has(beat)) {
                                set.delete(beat);
                            } else {
                                set.add(beat);
                            }
                        }
                        return keepUnchangedSelection(prev, [...set]);
                    });
                } else {
                    setSelectedPoints((prev) => keepUnchangedSelection(prev, found));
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
    point: AutomationPoint,
    event: ReactMouseEvent,
    lane: AutomationLane,
    setTensionDrag: SetStateFn<{ beat: number; initialTension: number } | null>
): DragCancel => {
    event.stopPropagation();
    if (refuseLinkedAutomationLaneEdit(lane.id)) {
        return noopCancel;
    }
    const initialTension = point.tension ?? 0;
    const flushPendingRecording = capturePendingGainRecordingFlush(lane.id);
    if (!setAutomationPointTension(lane.id, point, { expectedTension: initialTension, tension: initialTension })) {
        return noopCancel;
    }

    const restore = (expectedTension: number, tension: number): void => {
        if (!refuseLinkedAutomationLaneEdit(lane.id)) {
            setAutomationPointTension(lane.id, point, { expectedTension, tension });
        }
    };
    let currentTension = initialTension;
    setTensionDrag({ beat: point.beat, initialTension });
    const startY = event.clientY;
    return startMouseDrag(
        (me) => {
            const tension = Math.max(-1, Math.min(1, initialTension + (me.clientY - startY) / 100));
            if (setAutomationPointTension(lane.id, point, { expectedTension: currentTension, tension })) {
                currentTension = tension;
            }
        },
        () => {
            setTensionDrag(null);
            if (currentTension === initialTension || refuseLinkedAutomationLaneEdit(lane.id)) {
                return;
            }
            const stillCurrent = setAutomationPointTension(lane.id, point, {
                expectedTension: currentTension,
                tension: currentTension,
            });
            if (!stillCurrent) {
                return;
            }
            const finalTension = currentTension;
            flushPendingRecording();
            pushUndoEntry(
                'Change automation tension',
                () => restore(finalTension, initialTension),
                () => restore(initialTension, finalTension)
            );
        },
        () => {
            restore(currentTension, initialTension);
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
    selectedPoints: number[];
    setSelectedPoints: SetStateFn<number[]>;
    dragSession: ReturnType<typeof startAutomationPointDrag>;
};

const isBeatOccupied = (laneId: string, beat: number): boolean => {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    return lane?.points.some((point) => point.beat === beat) === true;
};

/** The selection holds beats, so a selected point that changes beat takes its selection with it. */
function carrySelectedBeat(selected: number[], fromBeat: number, toBeat: number, keepsFromBeat: boolean): number[] {
    if (!selected.includes(fromBeat)) {
        return selected;
    }
    let kept = selected;
    if (!keepsFromBeat) {
        kept = selected.filter((beat) => beat !== fromBeat);
    }
    if (kept.includes(toBeat)) {
        return kept;
    }
    return [...kept, toBeat];
}

/** One direction of a point move: the selections remembered either side of it, and the beats it joins. */
type SelectionMove = { from: number[]; to: number[]; leavingBeat: number; arrivingBeat: number };

/**
 * Restores the remembered selection while the user has not touched it. After that, only a selected
 * beat that the move leaves empty is carried along.
 */
function moveSelection(
    setSelectedPoints: SetStateFn<number[]>,
    laneId: string,
    { from, to, leavingBeat, arrivingBeat }: SelectionMove
): void {
    const isLeavingOccupied = isBeatOccupied(laneId, leavingBeat);
    setSelectedPoints((current) => {
        if (current === from) {
            return to;
        }
        if (isLeavingOccupied) {
            return current;
        }
        return carrySelectedBeat(current, leavingBeat, arrivingBeat, false);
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
    dragSession,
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
        dragSession.cancel();
        return;
    }

    const finalBeat = finalPoint.beat;
    const finalValue = finalPoint.value;
    const before = selectedPoints;
    const after = carrySelectedBeat(before, origBeat, finalBeat, isBeatOccupied(laneId, origBeat));
    const forward: SelectionMove = { from: before, to: after, leavingBeat: origBeat, arrivingBeat: finalBeat };
    const backward: SelectionMove = { from: after, to: before, leavingBeat: finalBeat, arrivingBeat: origBeat };

    moveSelection(setSelectedPoints, laneId, forward);
    dragSession.commit({ beat: finalBeat, value: finalValue }, () => {
        pushUndoEntry(
            'Move automation point',
            () => {
                if (refuseLinkedAutomationLaneEdit(laneId)) {
                    return;
                }
                if (updateAutomationPoint(laneId, finalBeat, origValue, origBeat, capturedId)) {
                    moveSelection(setSelectedPoints, laneId, backward);
                }
            },
            () => {
                if (refuseLinkedAutomationLaneEdit(laneId)) {
                    return;
                }
                if (updateAutomationPoint(laneId, origBeat, finalValue, finalBeat, capturedId)) {
                    moveSelection(setSelectedPoints, laneId, forward);
                }
            }
        );
    });
}

function findUniqueDraggedPoint(
    lane: AutomationLane,
    pointBeat: number,
    pointId: string | undefined
): AutomationPoint | undefined {
    const candidates = lane.points.filter((point) => {
        if (pointId !== undefined) {
            return pointId.length > 0 && point.id === pointId;
        }
        return Math.abs(point.beat - pointBeat) < 0.05;
    });
    if (candidates.length !== 1) {
        return undefined;
    }
    return candidates[0];
}

export const onPointMouseDown = (
    pointBeat: number,
    event: ReactMouseEvent,
    lane: AutomationLane,
    setDragPointBeat: SetStateFn<number | null>,
    setSelectedPoints: SetStateFn<number[]>,
    coords: CoordFns,
    pointId: string | undefined,
    selectedPoints: number[]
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

    const origPoint = findUniqueDraggedPoint(lane, pointBeat, pointId);
    if (!origPoint) {
        return noopCancel;
    }
    const capturedId = origPoint.id;
    const origBeat = origPoint.beat;
    const origValue = origPoint.value;
    let currentBeat = origBeat;
    const dragSession = startAutomationPointDrag(lane.id, origPoint);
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
            dragSession.update(newBeat, newValue);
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
                dragSession,
            });
        },
        () => {
            // `onMove` already wrote every intermediate position straight to the
            // store, so cancel must revert the point back to where it started —
            // through the same use case a commit would use — rather than just
            // clearing local UI state. No undo entry: reverting makes this a net
            // no-op, so there is nothing for the user to undo.
            dragSession.cancel();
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
    flushPendingGainRecordingHistory(laneId);
    writePointShapes(laneId, shapes);
    pushPointShapeUndo('Change automation curve', laneId, pointsBefore);
};
