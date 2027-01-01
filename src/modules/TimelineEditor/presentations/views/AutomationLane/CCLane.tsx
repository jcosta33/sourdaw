import { type ReactElement, type MouseEvent, type PointerEvent, type RefObject, useState } from 'react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    addMidiCC,
    removeMidiCC,
    moveMidiCC,
    restoreMidiCCPoints,
    revisitHandEditedCCReturns,
} from '#/modules/MIDI/useCases';

import { type MidiCC } from '../../../models/MidiNoteViewTypes';
import { beatToPianoRollX, pianoRollXToBeat } from '../../helpers/audibleNoteWindow';
import { handleClipLaneInsertKeyDown, readLaneValueAtBeat } from '../../helpers/clipLaneKeyboardInsert';
import { readClipPlayheadBeat } from '../../helpers/clipPlayheadBeat';
import { POINT_LANE_LEAD } from '../../helpers/pianoRollConstants';
import { refuseNoteEditOnFrozenTrack } from '../../helpers/refuseNoteEditOnFrozenTrack';
import { useLaneDragSession, type LanePointerPosition } from '../../hooks/useLaneDragSession';

import {
    POINT_LANE_BOTTOM_PAD,
    beatDraggedBy,
    laneYForValue,
    valueFromLaneY,
} from './notePropertyLane/notePropertyLaneModel';
import { PointLaneCurve } from './pointLane/PointLaneCurve';
import { PointLaneHandle } from './pointLane/PointLaneHandle';
import { usePointLane } from './pointLane/usePointLane';

const ccToY = (value: number, height: number): number => laneYForValue(value, height, POINT_LANE_BOTTOM_PAD);

const ccFromY = (y: number, height: number): number => valueFromLaneY(y, height, POINT_LANE_BOTTOM_PAD);

type CCLaneProps = {
    clipId: string | null;
    controller: number;
    beatWidth: number;
    contentWidth: number;
    /** The horizontally scrolling wrapper this lane is laid out inside. */
    scrollRef: RefObject<HTMLElement | null>;
};

type MidiLaneStoreState = {
    notesByClipId: Record<string, unknown[]>;
    ccByClipId: Record<string, MidiCC[]>;
    pitchBendByClipId: Record<string, unknown[]>;
};

function readCCRows(clipId: string): readonly MidiCC[] {
    return midiStore.value?.ccByClipId[clipId] ?? [];
}

function sameCCRow(first: MidiCC, second: MidiCC): boolean {
    return (
        first.id === second.id &&
        first.controller === second.controller &&
        first.value === second.value &&
        first.beat === second.beat &&
        first.channel === second.channel
    );
}

/** Undo only this transition's writes while retaining rows changed independently since it committed. */
function restoreChangedCCRows(clipId: string, before: readonly MidiCC[], after: readonly MidiCC[]): void {
    const beforeById = new Map(before.map((row) => [row.id, row]));
    const afterById = new Map(after.map((row) => [row.id, row]));
    const currentById = new Map(readCCRows(clipId).map((row) => [row.id, row]));
    // Compare only ids present on both sides: inserted or removed rows shift indexes
    // without changing a surviving row's order relative to the other survivors.
    const previousStanding = before.filter((row) => afterById.has(row.id));
    const nextStanding = after.filter((row) => beforeById.has(row.id));
    const reorderedIds = new Set(
        previousStanding.filter((row, index) => row.id !== nextStanding[index]?.id).map((row) => row.id)
    );
    const removedIds = new Set<string>();
    for (const row of after) {
        const previous = beforeById.get(row.id);
        if (previous && sameCCRow(previous, row) && !reorderedIds.has(row.id)) {
            continue;
        }
        const current = currentById.get(row.id);
        if (current && sameCCRow(current, row)) {
            removeMidiCC(clipId, row.id);
            removedIds.add(row.id);
        }
    }
    const restored = before.filter((row) => {
        const committed = afterById.get(row.id);
        if (!committed) {
            return !currentById.has(row.id);
        }
        return (!sameCCRow(row, committed) || reorderedIds.has(row.id)) && removedIds.has(row.id);
    });
    if (restored.length > 0) {
        restoreMidiCCPoints(clipId, restored, before);
    }
}

/** An empty lane has no line to follow, so a keyboard-inserted point starts at the controller's midpoint. */
const CC_INSERT_DEFAULT_VALUE = 64;

function addCCPointWithUndo(clipId: string, controller: number, beat: number, value: number): void {
    const channel = 0;
    // Capture the actual row transition: returned families can reuse ids or shrink,
    // while a gesture on another controller may not touch them at all.
    let beforeChange = readCCRows(clipId);
    const cc = addMidiCC(clipId, controller, value, beat, channel);
    let afterChange = readCCRows(clipId);
    const redo = (): void => {
        beforeChange = readCCRows(clipId);
        addMidiCC(clipId, cc.controller, cc.value, cc.beat, cc.channel, cc.id);
        afterChange = readCCRows(clipId);
    };
    pushUndoEntry('Add CC point', () => restoreChangedCCRows(clipId, beforeChange, afterChange), redo);
}

export const CCLane = ({ clipId, controller, beatWidth, scrollRef }: CCLaneProps): ReactElement => {
    const { canvasRef, containerRef, height, color, originBeat } = usePointLane({
        clipId,
        scrollRef,
        beatWidth,
        midValue: 64,
    });
    const { hasActiveDrag, beginDrag, dragHandlers } = useLaneDragSession();
    const [dragId, setDragId] = useState<string | null>(null);

    const midiState = useStore<MidiLaneStoreState>(midiStore, {
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });

    const allCc = clipId ? (midiState.ccByClipId[clipId] ?? []) : [];
    const points = [...allCc.filter((context: MidiCC) => context.controller === controller)].sort(
        (alpha: MidiCC, b: MidiCC) => alpha.beat - b.beat
    );

    const curve = points.map((point: MidiCC) => ({
        x: beatToPianoRollX(point.beat, beatWidth, originBeat),
        y: ccToY(point.value, height),
    }));

    const handleContainerClick = (event: MouseEvent<HTMLDivElement>) => {
        if (!clipId) {
            return;
        }
        const container = containerRef.current;
        if (!container) {
            return;
        }
        if ((event.target as HTMLElement).dataset.ccPoint || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }
        const rect = container.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;

        const beat = Math.max(originBeat, pianoRollXToBeat(x, beatWidth, originBeat));
        const value = ccFromY(y, rect.height);
        addCCPointWithUndo(clipId, controller, beat, value);
    };

    const insertPointAtPlayhead = (): void => {
        if (!clipId) {
            return;
        }
        const beat = readClipPlayheadBeat(clipId);
        if (beat === undefined || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }
        const value = Math.round(readLaneValueAtBeat(points, beat) ?? CC_INSERT_DEFAULT_VALUE);
        addCCPointWithUndo(clipId, controller, beat, value);
    };

    const handlePointPointerDown = (ccId: string, event: PointerEvent<HTMLDivElement>) => {
        event.stopPropagation();
        // Primary contact only — a right-button press belongs to the context menu, not to an edit.
        if (!clipId || hasActiveDrag() || event.button !== 0 || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }
        const container = containerRef.current;
        if (!container) {
            return;
        }
        const origPoint = points.find((param) => param.id === ccId);
        const origBeat = origPoint?.beat ?? 0;
        const origValue = origPoint?.value ?? 0;

        const rect = container.getBoundingClientRect();
        const pressX = event.clientX;
        const pressY = event.clientY;

        // The drag is relative to the press, so a press off the handle's centre moves nothing.
        const onMove = ({ clientX, clientY }: LanePointerPosition) => {
            const beat = beatDraggedBy(origBeat, clientX - pressX, beatWidth, originBeat);

            let value = origValue;
            if (clientY !== pressY) {
                value = ccFromY(ccToY(origValue, rect.height) + clientY - pressY, rect.height);
            }

            moveMidiCC(clipId, ccId, beat, value);
        };

        const onCommit = () => {
            setDragId(null);
            const finalPoint = (midiStore.value?.ccByClipId[clipId] ?? []).find((context) => context.id === ccId);
            if (finalPoint && (finalPoint.beat !== origBeat || finalPoint.value !== origValue)) {
                const finalBeat = finalPoint.beat;
                const finalValue = finalPoint.value;
                // Moving a hand point off or along a clip's head changes what its returns must restore, so
                // both the head it left and the one it joined are revisited on commit and redo.
                // Undo restores their captured rows because a revisit is not an inverse.
                const edited = { editedController: finalPoint.controller, editedRowId: finalPoint.id };
                const revisitBothEnds = (): void => {
                    revisitHandEditedCCReturns(clipId, { channel: finalPoint.channel, beat: origBeat }, edited);
                    revisitHandEditedCCReturns(clipId, { channel: finalPoint.channel, beat: finalBeat }, edited);
                };
                // Only the dragged row predates the gesture. Other rows are captured now,
                // so an independent edit made during the drag never becomes part of its inverse.
                let beforeChange = readCCRows(clipId).map((row) => {
                    if (row.id === ccId) {
                        return { ...row, beat: origBeat, value: origValue };
                    }
                    return row;
                });
                revisitBothEnds();
                let afterChange = readCCRows(clipId);
                pushUndoEntry(
                    'Move CC point',
                    () => restoreChangedCCRows(clipId, beforeChange, afterChange),
                    () => {
                        beforeChange = [...readCCRows(clipId)];
                        moveMidiCC(clipId, ccId, finalBeat, finalValue);
                        revisitBothEnds();
                        afterChange = readCCRows(clipId);
                    }
                );
            }
        };

        // Moves only rewrite this row in place, so putting its press-time beat and value back is
        // the whole revert; nothing was committed, so there is nothing to undo.
        const onCancel = () => {
            setDragId(null);
            if (origPoint) {
                moveMidiCC(clipId, ccId, origBeat, origValue);
            }
        };

        beginDrag({
            pointerId: event.pointerId,
            captureTarget: event.currentTarget,
            move: onMove,
            commit: onCommit,
            cancel: onCancel,
        });
        setDragId(ccId);
    };

    const handlePointDoubleClick = (ccId: string, event: MouseEvent<HTMLDivElement>) => {
        event.stopPropagation();
        if (!clipId || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }
        const point = points.find((param) => param.id === ccId);
        if (point) {
            const head = { channel: point.channel, beat: point.beat };
            const edited = { editedController: point.controller, editedRowId: point.id };
            let beforeChange = readCCRows(clipId);
            removeMidiCC(clipId, ccId);
            revisitHandEditedCCReturns(clipId, head, edited);
            let afterChange = readCCRows(clipId);
            pushUndoEntry(
                'Remove CC point',
                () => restoreChangedCCRows(clipId, beforeChange, afterChange),
                () => {
                    beforeChange = readCCRows(clipId);
                    removeMidiCC(clipId, ccId);
                    revisitHandEditedCCReturns(clipId, head, edited);
                    afterChange = readCCRows(clipId);
                }
            );
        } else {
            removeMidiCC(clipId, ccId);
        }
    };

    if (!clipId) {
        return (
            <Row justify="center" className="h-full">
                <div className="max-w-xs">
                    <DawBlockedState
                        compact
                        eyebrow="Clip Automation"
                        title="No clip selected"
                        description="Choose a MIDI clip to edit this CC lane."
                        summary="Controller curves are stored per clip, so this lane activates once a clip is focused."
                    />
                </div>
            </Row>
        );
    }

    // The move/end handlers live on the lane, not on the pressed handle: a point handle unmounts
    // as soon as the lane switches controller or the point leaves the clip, and the gesture must
    // not die with it. `touchAction: 'none'` keeps the browser's own pan/zoom from claiming the
    // stroke on touch — pointerup, pointercancel and lostpointercapture all bubble up to here.
    return (
        <div
            ref={containerRef}
            // `clip`, not `hidden`: a hidden box is a scroll container, which the sticky canvas would pin to.
            className="relative h-full w-full cursor-crosshair overflow-clip outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
            style={{ touchAction: 'none', overflowClipMargin: POINT_LANE_LEAD }}
            onClick={handleContainerClick}
            onKeyDown={(event) => handleClipLaneInsertKeyDown(event, insertPointAtPlayhead)}
            role="toolbar"
            tabIndex={0}
            aria-label={`CC ${controller} automation lane`}
            aria-keyshortcuts="Enter"
            {...dragHandlers}
        >
            <PointLaneCurve canvasRef={canvasRef} points={curve} baselineY={height} color={color} />
            {points.map((point: MidiCC) => (
                <PointLaneHandle
                    key={point.id}
                    kind="cc"
                    x={beatToPianoRollX(point.beat, beatWidth, originBeat)}
                    y={ccToY(point.value, height)}
                    color={color}
                    isDragging={dragId === point.id}
                    title={`Beat ${point.beat.toFixed(2)}: ${point.value}`}
                    onPointerDown={(event) => handlePointPointerDown(point.id, event)}
                    onDoubleClick={(event) => handlePointDoubleClick(point.id, event)}
                />
            ))}
            {points.length === 0 ? (
                <Row justify="center" className="absolute inset-0 pointer-events-none">
                    <p className="text-[11px] text-[var(--color-piano-roll-beat-number)]">Click to add CC points</p>
                </Row>
            ) : null}
        </div>
    );
};
