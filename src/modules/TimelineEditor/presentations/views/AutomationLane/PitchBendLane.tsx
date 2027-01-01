import { type ReactElement, type MouseEvent, type PointerEvent, type RefObject, useState } from 'react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { addPitchBend, removePitchBend, movePitchBend, restorePitchBend } from '#/modules/MIDI/useCases';
import { clampPitchBend, PITCH_BEND_CENTER } from '#/utils/midiData';

import { type MidiPitchBend } from '../../../models/MidiNoteViewTypes';
import { beatToPianoRollX, pianoRollXToBeat } from '../../helpers/audibleNoteWindow';
import { handleClipLaneInsertKeyDown, readLaneValueAtBeat } from '../../helpers/clipLaneKeyboardInsert';
import { readClipPlayheadBeat } from '../../helpers/clipPlayheadBeat';
import { POINT_LANE_LEAD } from '../../helpers/pianoRollConstants';
import { refuseNoteEditOnFrozenTrack } from '../../helpers/refuseNoteEditOnFrozenTrack';
import { useLaneDragSession, type LanePointerPosition } from '../../hooks/useLaneDragSession';

import {
    POINT_LANE_BOTTOM_PAD,
    beatDraggedBy,
    laneScaleAtY,
    laneYForValue,
} from './notePropertyLane/notePropertyLaneModel';
import { PointLaneCurve } from './pointLane/PointLaneCurve';
import { PointLaneHandle } from './pointLane/PointLaneHandle';
import { usePointLane } from './pointLane/usePointLane';

/** Half of the 0–127 value scale, where no bend sits: the middle of the band. */
const NO_BEND_VALUE = 63.5;

const bendToY = (bend: number, height: number): number =>
    laneYForValue((bend / PITCH_BEND_CENTER + 1) * NO_BEND_VALUE, height, POINT_LANE_BOTTOM_PAD);

// `|| 0` folds a rounded -0 into 0 so the store never holds a signed zero.
const toStoredBend = (bend: number): number => clampPitchBend(Math.round(bend)) || 0;

const bendFromY = (y: number, height: number): number => {
    const scale = laneScaleAtY(y, height, POINT_LANE_BOTTOM_PAD);
    return toStoredBend((scale / NO_BEND_VALUE - 1) * PITCH_BEND_CENTER);
};

type PitchBendLaneProps = {
    clipId: string | null;
    beatWidth: number;
    contentWidth: number;
    /** The horizontally scrolling wrapper this lane is laid out inside. */
    scrollRef: RefObject<HTMLElement | null>;
};

type PitchBendLaneStoreState = {
    notesByClipId: Record<string, unknown[]>;
    ccByClipId: Record<string, unknown[]>;
    pitchBendByClipId: Record<string, MidiPitchBend[]>;
};

function addPitchBendPointWithUndo(clipId: string, beat: number, value: number): void {
    const pb = addPitchBend(clipId, value, beat);
    pushUndoEntry(
        'Add pitch bend point',
        () => removePitchBend(clipId, pb.id),
        // Redo must re-create the point under the SAME id: a fresh id would
        // leave the undo side removing an id the store no longer holds.
        () => addPitchBend(clipId, pb.value, pb.beat, pb.channel, pb.id)
    );
}

export const PitchBendLane = ({ clipId, beatWidth, scrollRef }: PitchBendLaneProps): ReactElement => {
    const { canvasRef, containerRef, height, color, originBeat } = usePointLane({
        clipId,
        scrollRef,
        beatWidth,
        midValue: NO_BEND_VALUE,
    });
    const { hasActiveDrag, beginDrag, dragHandlers } = useLaneDragSession();
    const [dragId, setDragId] = useState<string | null>(null);

    const midiState = useStore<PitchBendLaneStoreState>(midiStore, {
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });

    const allPb = clipId ? (midiState.pitchBendByClipId[clipId] ?? []) : [];
    const points = [...allPb].sort((alpha: MidiPitchBend, b: MidiPitchBend) => alpha.beat - b.beat);

    const curve = points.map((point: MidiPitchBend) => ({
        x: beatToPianoRollX(point.beat, beatWidth, originBeat),
        y: bendToY(point.value, height),
    }));

    const handleContainerClick = (event: MouseEvent<HTMLDivElement>) => {
        if (!clipId) {
            return;
        }
        const container = containerRef.current;
        if (!container) {
            return;
        }

        if ((event.target as HTMLElement).dataset.pbPoint || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }

        const rect = container.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;

        const beat = Math.max(originBeat, pianoRollXToBeat(x, beatWidth, originBeat));
        const value = bendFromY(y, rect.height);
        addPitchBendPointWithUndo(clipId, beat, value);
    };

    const insertPointAtPlayhead = (): void => {
        if (!clipId) {
            return;
        }
        const beat = readClipPlayheadBeat(clipId);
        if (beat === undefined || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }
        // An empty lane has no line to follow; the centre is no bend.
        const value = toStoredBend(readLaneValueAtBeat(points, beat) ?? 0);
        addPitchBendPointWithUndo(clipId, beat, value);
    };

    const handlePointPointerDown = (pbId: string, event: PointerEvent<HTMLDivElement>) => {
        event.stopPropagation();
        // Primary contact only — a right-button press belongs to the context menu, not to an edit.
        if (!clipId || hasActiveDrag() || event.button !== 0 || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }
        const container = containerRef.current;
        if (!container) {
            return;
        }

        const origPoint = points.find((param) => param.id === pbId);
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
                value = bendFromY(bendToY(origValue, rect.height) + clientY - pressY, rect.height);
            }

            movePitchBend(clipId, pbId, beat, value);
        };

        const onCommit = () => {
            setDragId(null);
            const finalPoint = (midiStore.value?.pitchBendByClipId[clipId] ?? []).find((param) => param.id === pbId);
            if (finalPoint && (finalPoint.beat !== origBeat || finalPoint.value !== origValue)) {
                const finalBeat = finalPoint.beat;
                const finalValue = finalPoint.value;
                pushUndoEntry(
                    'Move pitch bend point',
                    () => movePitchBend(clipId, pbId, origBeat, origValue),
                    () => movePitchBend(clipId, pbId, finalBeat, finalValue)
                );
            }
        };

        // Moves only rewrite this row in place, so putting its press-time beat and value back is
        // the whole revert; nothing was committed, so there is nothing to undo.
        const onCancel = () => {
            setDragId(null);
            if (origPoint) {
                movePitchBend(clipId, pbId, origBeat, origValue);
            }
        };

        beginDrag({
            pointerId: event.pointerId,
            captureTarget: event.currentTarget,
            move: onMove,
            commit: onCommit,
            cancel: onCancel,
        });
        setDragId(pbId);
    };

    const handlePointDoubleClick = (pbId: string, event: MouseEvent<HTMLDivElement>) => {
        event.stopPropagation();
        if (!clipId || refuseNoteEditOnFrozenTrack([clipId])) {
            return;
        }
        const point = points.find((param) => param.id === pbId);
        if (point) {
            // The clip's rows in store order, so undo puts the point back where it stood
            // among the rows on its beat: the player breaks same-beat ties by list order.
            const previousOrder = allPb.map(({ id }) => ({ id }));
            removePitchBend(clipId, pbId);
            pushUndoEntry(
                'Remove pitch bend point',
                // Restore the whole removed row, its own id included, so the redo side's
                // remove still names a point the store holds and a recorded row keeps its mark.
                () => restorePitchBend(clipId, point, previousOrder),
                () => removePitchBend(clipId, pbId)
            );
        } else {
            removePitchBend(clipId, pbId);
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
                        description="Choose a MIDI clip to edit its pitch bend lane."
                        summary="Pitch bend is edited per clip, with the center line and gesture curve appearing once a clip is focused."
                    />
                </div>
            </Row>
        );
    }

    // The move/end handlers live on the lane, not on the pressed handle: a point handle unmounts
    // as soon as the editor focuses another clip or the point leaves it, and the gesture must not
    // die with it. `touchAction: 'none'` keeps the browser's own pan/zoom from claiming the stroke
    // on touch — pointerup, pointercancel and lostpointercapture all bubble up to here.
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
            aria-label="Pitch bend automation lane"
            aria-keyshortcuts="Enter"
            {...dragHandlers}
        >
            <PointLaneCurve canvasRef={canvasRef} points={curve} baselineY={bendToY(0, height)} color={color} />
            {points.map((point: MidiPitchBend) => (
                <PointLaneHandle
                    key={point.id}
                    kind="pb"
                    x={beatToPianoRollX(point.beat, beatWidth, originBeat)}
                    y={bendToY(point.value, height)}
                    color={color}
                    isDragging={dragId === point.id}
                    title={`Beat ${point.beat.toFixed(2)}: ${point.value} (center: 0)`}
                    onPointerDown={(event) => handlePointPointerDown(point.id, event)}
                    onDoubleClick={(event) => handlePointDoubleClick(point.id, event)}
                />
            ))}
            {points.length === 0 ? (
                <Row justify="center" className="absolute inset-0 pointer-events-none">
                    <p className="text-[11px] text-[var(--color-piano-roll-beat-number)]">
                        Click to add pitch bend points (center = no bend)
                    </p>
                </Row>
            ) : null}
        </div>
    );
};
