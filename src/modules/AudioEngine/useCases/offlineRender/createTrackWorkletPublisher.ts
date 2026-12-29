import { normalizeNoteExpression } from '../../engine/noteExpression';

import { type PedalMove } from './heldPedalLifts';
import { liftPedalsHeldAt } from './liftPedalsHeldAt';
import { type OfflineTrackNoteTargets } from './resolveOfflineTrackNoteTargets';
import {
    type PendingControlWorkletEvent,
    type PendingNoteWorkletEvent,
    type PendingWorkletEvent,
} from './types';

export type OfflineScheduledMpe = {
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    pitchBendRangeSemitones?: number;
};

export type OfflineWorkletMidiEvent = {
    time: number;
    type: 'on' | 'off';
    pitch: number;
    velocity: number;
    duration: number;
    toasterPadIndex: number;
    articulationId?: number;
    channel?: number;
    /** Present on a note-on whose note recorded per-note expression. */
    mpe?: OfflineScheduledMpe;
    /** The note's recorded curve changes after its note-on, in time order. */
    expressionChanges?: { time: number; mpe: OfflineScheduledMpe }[];
};

export type OfflineDroppedPedalMove = Pick<PedalMove, 'time' | 'controller' | 'value'>;

type OfflineWorkletControlEvent = {
    time: number;
    controller: number;
    value: number;
    atClipClose: boolean;
};

type CreateTrackWorkletPublisherInput = {
    target: OfflineTrackNoteTargets;
    pendingWorkletEvents?: PendingWorkletEvent[];
    durationSeconds: number;
    delayedRegionEndSeconds: number;
};

export type OfflineTrackWorkletPublisher = {
    recordNote(event: OfflineWorkletMidiEvent): void;
    recordControl(event: OfflineWorkletControlEvent): void;
    recordDroppedControl(move: OfflineDroppedPedalMove): void;
    flush(): void;
};

type FlushTrackWorkletEventsInput = {
    target: OfflineTrackNoteTargets;
    pendingWorkletEvents: PendingWorkletEvent[] | undefined;
    noteEvents: readonly OfflineWorkletMidiEvent[];
    controlEvents: readonly OfflineWorkletControlEvent[];
    droppedControlMoves: readonly OfflineDroppedPedalMove[];
    durationSeconds: number;
    delayedRegionEndSeconds: number;
};

type FlushWorkletControlsInput = {
    target: OfflineTrackNoteTargets;
    pendingWorkletEvents: PendingWorkletEvent[];
    controlEvents: readonly OfflineWorkletControlEvent[];
    droppedControlMoves: readonly OfflineDroppedPedalMove[];
    durationSeconds: number;
    delayedRegionEndSeconds: number;
};

type FlushWorkletNotesInput = {
    target: OfflineTrackNoteTargets;
    pendingWorkletEvents: PendingWorkletEvent[];
    noteEvents: readonly OfflineWorkletMidiEvent[];
};

function flushWorkletControls({
    target,
    pendingWorkletEvents,
    controlEvents,
    droppedControlMoves,
    durationSeconds,
    delayedRegionEndSeconds,
}: FlushWorkletControlsInput): void {
    const dispatchControl = target.dispatchControl;
    if (!dispatchControl) {
        return;
    }
    const pendingControls: PendingControlWorkletEvent[] = [];
    for (const event of controlEvents) {
        let type: PendingControlWorkletEvent['type'] = 'control';
        if (event.atClipClose) {
            type = 'closing-control';
        }
        pendingControls.push({
            time: event.time,
            type,
            controller: event.controller,
            value: event.value,
            dispatch: dispatchControl,
        });
    }
    if (delayedRegionEndSeconds < durationSeconds) {
        const lifted = liftPedalsHeldAt(
            pendingControls,
            droppedControlMoves,
            delayedRegionEndSeconds,
            dispatchControl
        );
        pendingControls.push(...lifted);
    }
    for (const controlEvent of pendingControls) {
        pendingWorkletEvents.push(controlEvent);
    }
}

function flushWorkletNotes({
    target,
    pendingWorkletEvents,
    noteEvents,
}: FlushWorkletNotesInput): void {
    const route = target.route;
    if (route.kind !== 'instrument' || noteEvents.length === 0) {
        return;
    }
    const instrumentControls = route.instrumentControls;
    const dispatchExpression = target.dispatchExpression;
    for (const event of noteEvents) {
        const pendingEvent: PendingNoteWorkletEvent = {
            time: event.time,
            type: event.type,
            pitch: event.pitch,
            velocity: event.velocity,
            instrumentControls,
            isToaster: target.isToaster,
            toasterPadIndex: event.toasterPadIndex,
        };
        if (event.articulationId !== undefined) {
            pendingEvent.articulationId = event.articulationId;
        }
        if (event.channel !== undefined) {
            pendingEvent.channel = event.channel;
        }
        pendingWorkletEvents.push(pendingEvent);

        if (event.type !== 'on' || !dispatchExpression) {
            continue;
        }
        // Live playback posts the note-on and then this, at one sample
        // frame, so the worklet applies it to the voice that note-on just
        // started; the note's curve changes follow at their own times. The
        // recorded bend depth — the MPE member default when the note
        // predates RPN 0 decoding — is the range it was performed under,
        // and `normalizeNoteExpression` owns the conversion to engine
        // units for both paths.
        const updates: NonNullable<OfflineWorkletMidiEvent['expressionChanges']> = [];
        if (event.mpe) {
            updates.push({ time: event.time, mpe: event.mpe });
        }
        if (event.expressionChanges) {
            updates.push(...event.expressionChanges);
        }
        for (const { time, mpe } of updates) {
            const { bendSemitones, pressure, slide } = normalizeNoteExpression(mpe, mpe.pitchBendRangeSemitones);
            pendingWorkletEvents.push({
                time,
                type: 'expression',
                pitch: event.pitch,
                channel: event.channel ?? 0,
                dispatch: dispatchExpression,
                bendSemitones,
                pressure,
                slide,
            });
        }
    }
}

function flushTrackWorkletEvents(input: FlushTrackWorkletEventsInput): void {
    const pendingWorkletEvents = input.pendingWorkletEvents;
    if (!pendingWorkletEvents) {
        return;
    }
    flushWorkletControls({
        target: input.target,
        pendingWorkletEvents,
        controlEvents: input.controlEvents,
        droppedControlMoves: input.droppedControlMoves,
        durationSeconds: input.durationSeconds,
        delayedRegionEndSeconds: input.delayedRegionEndSeconds,
    });
    flushWorkletNotes({
        target: input.target,
        pendingWorkletEvents,
        noteEvents: input.noteEvents,
    });
}

/**
 * The sole owner of an offline track's pending worklet records. The scheduler
 * records notes, controllers and dropped controller moves here; flush appends
 * the caller's worklet events once, controls first with their region-end pedal
 * lifts, then notes with their expression updates.
 */
export function createTrackWorkletPublisher(input: CreateTrackWorkletPublisherInput): OfflineTrackWorkletPublisher {
    const noteEvents: OfflineWorkletMidiEvent[] = [];
    const controlEvents: OfflineWorkletControlEvent[] = [];
    const droppedControlMoves: OfflineDroppedPedalMove[] = [];

    function recordNote(event: OfflineWorkletMidiEvent): void {
        noteEvents.push(event);
    }
    function recordControl(event: OfflineWorkletControlEvent): void {
        controlEvents.push(event);
    }
    function recordDroppedControl(move: OfflineDroppedPedalMove): void {
        droppedControlMoves.push(move);
    }
    function flush(): void {
        flushTrackWorkletEvents({
            target: input.target,
            pendingWorkletEvents: input.pendingWorkletEvents,
            noteEvents,
            controlEvents,
            droppedControlMoves,
            durationSeconds: input.durationSeconds,
            delayedRegionEndSeconds: input.delayedRegionEndSeconds,
        });
    }

    return { recordNote, recordControl, recordDroppedControl, flush };
}
