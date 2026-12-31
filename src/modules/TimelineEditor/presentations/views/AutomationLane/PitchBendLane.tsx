import { type ReactElement, type MouseEvent, type PointerEvent, useState, useRef } from 'react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    addPitchBend,
    removePitchBend,
    movePitchBend,
    restorePitchBend,
    resolveMidiControlPointFloor,
} from '#/modules/MIDI/useCases';
import { clampPitchBend, PITCH_BEND_CENTER } from '#/utils/midiData';
import { cn } from '#/utils/Styles/cn';

import { type MidiPitchBend } from '../../../models/MidiNoteViewTypes';
import { clipControlPointCoordinates } from '../../helpers/clipControlPointCoordinates';
import { handleClipLaneInsertKeyDown, readLaneValueAtBeat } from '../../helpers/clipLaneKeyboardInsert';
import { readClipPlayheadBeat } from '../../helpers/clipPlayheadBeat';
import { refuseNoteEditOnFrozenTrack } from '../../helpers/refuseNoteEditOnFrozenTrack';
import { useLaneDragSession, type LanePointerPosition } from '../../hooks/useLaneDragSession';

type PitchBendLaneProps = {
    clipId: string | null;
    beatWidth: number;
    contentWidth: number;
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

export const PitchBendLane = ({ clipId, beatWidth }: PitchBendLaneProps): ReactElement => {
    const containerRef = useRef<HTMLDivElement>(null);
    const { hasActiveDrag, beginDrag, dragHandlers } = useLaneDragSession();
    const [dragId, setDragId] = useState<string | null>(null);

    const midiState = useStore<PitchBendLaneStoreState>(midiStore, {
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    });

    const allPb = clipId ? (midiState.pitchBendByClipId[clipId] ?? []) : [];
    const points = [...allPb].sort((alpha: MidiPitchBend, b: MidiPitchBend) => alpha.beat - b.beat);

    const tracks = useStore(trackStore)?.tracks ?? [];
    const floor = resolveMidiControlPointFloor(clipId, tracks);
    const { beatToX, xToBeat } = clipControlPointCoordinates(beatWidth, floor);
    // Centre (0) sits at the lane's vertical middle; the 4px margins keep the
    // extremes inside the lane.
    const valueToY = (value: number, height: number): number =>
        height / 2 - (value / PITCH_BEND_CENTER) * ((height - 8) / 2);
    // `|| 0` folds a rounded -0 into 0 so the store never holds a signed zero.
    const yToValue = (y: number, height: number): number =>
        clampPitchBend(Math.round(((height / 2 - y) / ((height - 8) / 2)) * PITCH_BEND_CENTER)) || 0;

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
        const height = rect.height;

        const beat = xToBeat(x);
        const value = yToValue(y, height);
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
        const value = clampPitchBend(Math.round(readLaneValueAtBeat(points, beat) ?? 0)) || 0;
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
        const height = rect.height;

        const onMove = ({ clientX, clientY }: LanePointerPosition) => {
            const mx = clientX - rect.left;
            const my = clientY - rect.top;

            const beat = xToBeat(mx);
            const value = yToValue(my, height);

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

    const containerHeight = containerRef.current?.clientHeight ?? 80;
    const centerY = valueToY(0, containerHeight);

    // The move/end handlers live on the lane, not on the pressed handle: a point handle unmounts
    // as soon as the editor focuses another clip or the point leaves it, and the gesture must not
    // die with it. `touchAction: 'none'` keeps the browser's own pan/zoom from claiming the stroke
    // on touch — pointerup, pointercancel and lostpointercapture all bubble up to here.
    return (
        <div
            ref={containerRef}
            className="relative h-full w-full cursor-crosshair overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
            style={{ touchAction: 'none' }}
            onClick={handleContainerClick}
            onKeyDown={(event) => handleClipLaneInsertKeyDown(event, insertPointAtPlayhead)}
            role="toolbar"
            tabIndex={0}
            aria-label="Pitch bend automation lane"
            aria-keyshortcuts="Enter"
            {...dragHandlers}
        >
            <svg className="absolute inset-0 pointer-events-none" width="100%" height="100%">
                <line
                    x1="0"
                    y1={centerY}
                    x2="100%"
                    y2={centerY}
                    stroke="rgba(255, 255, 255, 0.12)"
                    strokeWidth="1"
                    strokeDasharray="4 3"
                />
                {points.length > 1 ? (
                    <polyline
                        fill="none"
                        stroke="rgba(80, 180, 220, 0.5)"
                        strokeWidth="1.5"
                        points={points
                            .map((param: MidiPitchBend) => {
                                const h = containerRef.current?.clientHeight ?? 80;
                                return `${beatToX(param.beat)},${valueToY(param.value, h)}`;
                            })
                            .join(' ')}
                    />
                ) : null}
            </svg>
            {points.map((point: MidiPitchBend) => {
                const h = containerRef.current?.clientHeight ?? 80;
                const x = beatToX(point.beat);
                const y = valueToY(point.value, h);
                const isDragging = dragId === point.id;

                return (
                    <div
                        key={point.id}
                        data-pb-point="true"
                        className={cn(
                            'absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-[var(--color-accent-cyan)] cursor-grab transition-shadow',
                            isDragging
                                ? 'bg-[var(--color-accent-cyan)] shadow-[0_0_6px_rgba(80,180,220,0.6)] cursor-grabbing'
                                : 'bg-[var(--color-accent-cyan)]/80 hover:bg-[var(--color-accent-cyan)] hover:shadow-[0_0_4px_rgba(80,180,220,0.4)]'
                        )}
                        style={{ left: x, top: y, touchAction: 'none' }}
                        title={`Beat ${point.beat.toFixed(2)}: ${point.value} (center: 0)`}
                        onPointerDown={(event) => handlePointPointerDown(point.id, event)}
                        onDoubleClick={(event) => handlePointDoubleClick(point.id, event)}
                    />
                );
            })}
            {points.length === 0 ? (
                <Row justify="center" className="h-full pointer-events-none">
                    <p className="text-[10px] text-muted-foreground">
                        Click to add pitch bend points (center = no bend)
                    </p>
                </Row>
            ) : null}
        </div>
    );
};
