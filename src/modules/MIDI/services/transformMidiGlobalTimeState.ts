import { clampMidiData7, clampVelocity, DEFAULT_NOTE_PROBABILITY, DEFAULT_NOTE_VELOCITY } from '#/utils/midiData';

import { pitchBendLaneKey } from './pitchBendLaneKey';
import {
    reconcileCarriedBendRanges,
    type CarriedBendRecording,
    type EditedClipHead,
    type PlacedCarriedBendRangeMessage,
} from './reconcileCarriedBendRanges';
import {
    carriedBendReturnIdKey,
    isRegisteredParameterController,
    reconcileRegisteredParameterMessages,
    type ChannelRegisteredParameterMessage,
} from './registeredParameterState';
import { sliceMidiNoteExtent } from './sliceMidiNoteExtent';

import type { MidiCC, MidiNote, MidiPitchBend } from '../models/MidiNote';

export type MidiGlobalTimeState = {
    probabilitySeed: number;
    notesByClipId: Record<string, MidiNote[]>;
    ccByClipId: Record<string, MidiCC[]>;
    pitchBendByClipId: Record<string, MidiPitchBend[]>;
    migratedAbsoluteNoteClipIds?: string[];
};

export type MidiGlobalTimeShiftClip = {
    clipId: string;
    eligible: boolean;
    startBeat: number;
    endBeat: number;
    midiOffsetBeats: number;
};

export type MidiGeneratedNoteIdentityRequest = {
    role: 'split-right' | 'duplicate-clone';
    sourceClipId: string;
    sourceNoteId: string;
    sourceNoteIndex: number;
    targetClipId: string;
};

export type MidiGlobalTimeCommand =
    | {
          type: 'shift';
          atBeat: number;
          beatDelta: number;
          clips: readonly MidiGlobalTimeShiftClip[];
      }
    | {
          type: 'split-notes';
          sourceClipId: string;
          targetClipId: string;
          splitBeat: number;
          discardBeforeBeat?: number;
          /**
           * Media windows of the source clip that stay on the source clip in
           * addition to the stored-position distribution (#5112): a comped
           * loop-pass clip's left fragment plays pass media stored deeper in
           * the shared note array than the cut, so notes overlapping a played
           * window are kept whole — in their own coordinates, beside whatever
           * the boundary distribution below does with them. The fragments'
           * selection windows never read the duplicate copies, and the
           * whole-note copy is what the unsplit comped clip sounds.
           */
          retainOnSourceWindows?: readonly { start: number; end: number }[];
          /**
           * The source loops, so the target is a fragment of its loop and
           * not of the rows after the cut: the target receives an exact copy
           * of every source row in the source's own coordinates and the
           * source keeps all of its rows, and `discardBeforeBeat` and
           * `retainOnSourceWindows` partition nothing. The fragment's content
           * offset and loop anchor (`midiFragmentWindowEntry`) make the copy
           * play the source's passes from the cut on.
           */
          copiesLoopMaterial?: true;
      }
    | {
          type: 'remove-clips';
          clipIds: readonly string[];
      }
    | {
          type: 'copy-notes';
          sourceClipId: string;
          targetClipId: string;
      };

type TransformMidiGlobalTimeStateInput = {
    state: MidiGlobalTimeState;
    commands: readonly MidiGlobalTimeCommand[];
    targetNoteIds?: readonly string[];
};

type TransformMidiGlobalTimeStateResult =
    | {
          status: 'rejected';
          hasChanges: false;
          state: MidiGlobalTimeState;
          identityRequests: readonly MidiGeneratedNoteIdentityRequest[];
      }
    | {
          status: 'ready';
          hasChanges: boolean;
          state: MidiGlobalTimeState;
          identityRequests: readonly MidiGeneratedNoteIdentityRequest[];
      };

type IdentityCursor = {
    requests: MidiGeneratedNoteIdentityRequest[];
    targetNoteIds: readonly string[] | undefined;
    usedNoteIds: Set<string>;
};

type TransformCommandResult =
    | { status: 'rejected'; state: MidiGlobalTimeState }
    | { status: 'ready'; hasChanges: boolean; state: MidiGlobalTimeState };

type TransformEventArrayInput<TRow> = {
    events: TRow[];
    windowStartMedia: number;
    beatDelta: number;
    readBeat: (event: TRow) => number;
    withBeat: (event: TRow, beat: number) => TRow;
};

type TransformedEventArray<TRow> = { status: 'rejected' } | { status: 'ready'; hasChanges: boolean; events: TRow[] };

function transformEventArray<TRow>({
    events,
    windowStartMedia,
    beatDelta,
    readBeat,
    withBeat,
}: TransformEventArrayInput<TRow>): TransformedEventArray<TRow> {
    let hasChanges = false;
    const nextEvents: TRow[] = [];

    for (const event of events) {
        const currentBeat = readBeat(event);
        if (currentBeat < windowStartMedia) {
            nextEvents.push(event);
            continue;
        }

        const shiftedBeat = currentBeat + beatDelta;
        if (!Number.isFinite(shiftedBeat)) {
            return { status: 'rejected' };
        }
        if (shiftedBeat === currentBeat) {
            nextEvents.push(event);
            continue;
        }

        hasChanges = true;
        nextEvents.push(withBeat(event, shiftedBeat));
    }

    if (!hasChanges) {
        return { status: 'ready', hasChanges: false, events };
    }

    return { status: 'ready', hasChanges: true, events: nextEvents };
}

type TransformEventMapInput<TRow> = {
    eventsByClipId: Record<string, TRow[]>;
    clipsById: ReadonlyMap<string, MidiGlobalTimeShiftClip>;
    atBeat: number;
    beatDelta: number;
    readBeat: (event: TRow) => number;
    withBeat: (event: TRow, beat: number) => TRow;
};

type TransformedEventMap<TRow> =
    | { status: 'rejected' }
    | {
          status: 'ready';
          hasChanges: boolean;
          eventsByClipId: Record<string, TRow[]>;
      };

function transformEventMap<TRow>({
    eventsByClipId,
    clipsById,
    atBeat,
    beatDelta,
    readBeat,
    withBeat,
}: TransformEventMapInput<TRow>): TransformedEventMap<TRow> {
    let hasChanges = false;
    let nextEventsByClipId = eventsByClipId;

    for (const [clipId, events] of Object.entries(eventsByClipId)) {
        if (events.length === 0) {
            continue;
        }

        const clip = clipsById.get(clipId);
        if (!clip || !clip.eligible || clip.startBeat >= atBeat || clip.endBeat <= atBeat) {
            continue;
        }

        const windowStartMedia = atBeat - clip.startBeat + clip.midiOffsetBeats;
        if (!Number.isFinite(windowStartMedia)) {
            return { status: 'rejected' };
        }

        const transformedEvents = transformEventArray({
            events,
            windowStartMedia,
            beatDelta,
            readBeat,
            withBeat,
        });
        if (transformedEvents.status === 'rejected') {
            return transformedEvents;
        }
        if (!transformedEvents.hasChanges) {
            continue;
        }

        if (!hasChanges) {
            nextEventsByClipId = { ...eventsByClipId };
        }
        hasChanges = true;
        nextEventsByClipId[clipId] = transformedEvents.events;
    }

    return { status: 'ready', hasChanges, eventsByClipId: nextEventsByClipId };
}

function transformShift(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'shift' }>
): TransformCommandResult {
    if (!Number.isFinite(command.atBeat) || !Number.isFinite(command.beatDelta)) {
        return { status: 'rejected', state };
    }
    if (command.beatDelta === 0) {
        return { status: 'ready', hasChanges: false, state };
    }

    const clipsById = new Map(command.clips.map((clip) => [clip.clipId, clip]));
    const notes = transformEventMap({
        eventsByClipId: state.notesByClipId,
        clipsById,
        atBeat: command.atBeat,
        beatDelta: command.beatDelta,
        readBeat: (note) => note.startBeat,
        withBeat: (note, startBeat) => ({ ...note, startBeat }),
    });
    if (notes.status === 'rejected') {
        return { status: 'rejected', state };
    }

    const ccs = transformEventMap({
        eventsByClipId: state.ccByClipId,
        clipsById,
        atBeat: command.atBeat,
        beatDelta: command.beatDelta,
        readBeat: (event) => event.beat,
        withBeat: (event, beat) => ({ ...event, beat }),
    });
    if (ccs.status === 'rejected') {
        return { status: 'rejected', state };
    }

    const pitchBends = transformEventMap({
        eventsByClipId: state.pitchBendByClipId,
        clipsById,
        atBeat: command.atBeat,
        beatDelta: command.beatDelta,
        readBeat: (event) => event.beat,
        withBeat: (event, beat) => ({ ...event, beat }),
    });
    if (pitchBends.status === 'rejected') {
        return { status: 'rejected', state };
    }

    const hasChanges = notes.hasChanges || ccs.hasChanges || pitchBends.hasChanges;
    if (!hasChanges) {
        return { status: 'ready', hasChanges: false, state };
    }

    return {
        status: 'ready',
        hasChanges: true,
        state: {
            ...state,
            notesByClipId: notes.eventsByClipId,
            ccByClipId: ccs.eventsByClipId,
            pitchBendByClipId: pitchBends.eventsByClipId,
        },
    };
}

function takeTargetNoteId(cursor: IdentityCursor, request: MidiGeneratedNoteIdentityRequest): string | null {
    const requestIndex = cursor.requests.length;
    cursor.requests.push(request);

    if (!cursor.targetNoteIds) {
        return `planned-midi-note-${requestIndex}`;
    }

    const targetNoteId = cursor.targetNoteIds[requestIndex];
    if (typeof targetNoteId !== 'string' || targetNoteId.trim().length === 0 || cursor.usedNoteIds.has(targetNoteId)) {
        return null;
    }

    cursor.usedNoteIds.add(targetNoteId);
    return targetNoteId;
}

/**
 * The part of `note` from `fromOffset` beats after its start, rebased onto the
 * target clip's origin. Recorded expression stays where it was performed: the
 * half starts from the value in effect at the split and keeps the later points.
 */
function createSplitRightHalf(note: MidiNote, fromOffset: number, duration: number, id: string): MidiNote {
    const sliced = sliceMidiNoteExtent(note, { fromOffset, duration });
    const rightHalf: MidiNote = {
        id,
        pitch: note.pitch,
        startBeat: 0,
        duration,
        velocity: note.velocity,
        probability: note.probability ?? DEFAULT_NOTE_PROBABILITY,
    };

    if (sliced.pressure !== undefined) {
        rightHalf.pressure = sliced.pressure;
    }
    if (sliced.slide !== undefined) {
        rightHalf.slide = sliced.slide;
    }
    if (sliced.pitchBend !== undefined) {
        rightHalf.pitchBend = sliced.pitchBend;
    }
    // Per-note expression that the field-by-field rebuild used to drop:
    // the MPE channel carries voice routing, and the bend range is what
    // makes a recorded pitchBend mean anything.
    if (note.pitchBendRangeSemitones !== undefined) {
        rightHalf.pitchBendRangeSemitones = note.pitchBendRangeSemitones;
    }
    if (note.channel !== undefined) {
        rightHalf.channel = note.channel;
    }
    if (note.articulation !== undefined) {
        rightHalf.articulation = note.articulation;
    }
    if (sliced.expression !== undefined) {
        rightHalf.expression = sliced.expression;
    }
    if (note.recordingPassIndex !== undefined) {
        rightHalf.recordingPassIndex = note.recordingPassIndex;
    }

    return rightHalf;
}

type SplitNotesResult = { status: 'rejected' } | { status: 'ready'; left: MidiNote[]; right: MidiNote[] };

function splitSourceNotes(
    sourceNotes: readonly MidiNote[],
    command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }>,
    cursor: IdentityCursor
): SplitNotesResult {
    const leftNotes: MidiNote[] = [];
    const rightNotes: MidiNote[] = [];

    for (const [sourceNoteIndex, note] of sourceNotes.entries()) {
        const noteEnd = note.startBeat + note.duration;
        if (!Number.isFinite(noteEnd)) {
            return { status: 'rejected' };
        }

        // Retention first, on top of the stored-position distribution: a note
        // overlapping a played window stays whole on the source clip in its own
        // coordinates (#5112). The chain below still runs, so the right
        // fragment's rebased copy — which its own comp fragments read — is
        // unaffected. The left side is exclusive: the retention push is the
        // note's whole stored copy, so the left-keep and left-slice clauses
        // must not push it again (a played window reaching into the keep zone
        // used to store the same note twice, #5213).
        const retained = command.retainOnSourceWindows?.some(
            (window) => note.startBeat < window.end && noteEnd > window.start
        );
        if (retained) {
            leftNotes.push(note);
        }

        if (command.discardBeforeBeat !== undefined) {
            if (noteEnd <= command.discardBeforeBeat) {
                if (!retained) {
                    leftNotes.push(note);
                }
                continue;
            }
            if (note.startBeat < command.discardBeforeBeat) {
                const leftDuration = command.discardBeforeBeat - note.startBeat;
                if (!Number.isFinite(leftDuration)) {
                    return { status: 'rejected' };
                }
                if (!retained) {
                    leftNotes.push(sliceMidiNoteExtent(note, { fromOffset: 0, duration: leftDuration }));
                }
                if (noteEnd > command.splitBeat) {
                    const rightDuration = noteEnd - command.splitBeat;
                    if (!Number.isFinite(rightDuration)) {
                        return { status: 'rejected' };
                    }
                    const request: MidiGeneratedNoteIdentityRequest = {
                        role: 'split-right',
                        sourceClipId: command.sourceClipId,
                        sourceNoteId: note.id,
                        sourceNoteIndex,
                        targetClipId: command.targetClipId,
                    };
                    const targetNoteId = takeTargetNoteId(cursor, request);
                    if (!targetNoteId) {
                        return { status: 'rejected' };
                    }
                    rightNotes.push(
                        createSplitRightHalf(note, command.splitBeat - note.startBeat, rightDuration, targetNoteId)
                    );
                }
                continue;
            }
            if (note.startBeat >= command.splitBeat) {
                const rebasedStartBeat = note.startBeat - command.splitBeat;
                if (!Number.isFinite(rebasedStartBeat)) {
                    return { status: 'rejected' };
                }
                rightNotes.push({ ...note, startBeat: rebasedStartBeat });
                continue;
            }
            if (noteEnd > command.splitBeat) {
                const rightDuration = noteEnd - command.splitBeat;
                if (!Number.isFinite(rightDuration)) {
                    return { status: 'rejected' };
                }
                const request: MidiGeneratedNoteIdentityRequest = {
                    role: 'split-right',
                    sourceClipId: command.sourceClipId,
                    sourceNoteId: note.id,
                    sourceNoteIndex,
                    targetClipId: command.targetClipId,
                };
                const targetNoteId = takeTargetNoteId(cursor, request);
                if (!targetNoteId) {
                    return { status: 'rejected' };
                }
                rightNotes.push(
                    createSplitRightHalf(note, command.splitBeat - note.startBeat, rightDuration, targetNoteId)
                );
            }
            continue;
        }

        if (noteEnd <= command.splitBeat) {
            if (!retained) {
                leftNotes.push(note);
            }
            continue;
        }
        if (note.startBeat >= command.splitBeat) {
            const rebasedStartBeat = note.startBeat - command.splitBeat;
            if (!Number.isFinite(rebasedStartBeat)) {
                return { status: 'rejected' };
            }
            rightNotes.push({ ...note, startBeat: rebasedStartBeat });
            continue;
        }

        const leftDuration = command.splitBeat - note.startBeat;
        const rightDuration = noteEnd - command.splitBeat;
        if (!Number.isFinite(leftDuration) || !Number.isFinite(rightDuration)) {
            return { status: 'rejected' };
        }
        if (!retained) {
            leftNotes.push(sliceMidiNoteExtent(note, { fromOffset: 0, duration: leftDuration }));
        }
        const request: MidiGeneratedNoteIdentityRequest = {
            role: 'split-right',
            sourceClipId: command.sourceClipId,
            sourceNoteId: note.id,
            sourceNoteIndex,
            targetClipId: command.targetClipId,
        };
        const targetNoteId = takeTargetNoteId(cursor, request);
        if (!targetNoteId) {
            return { status: 'rejected' };
        }
        rightNotes.push(createSplitRightHalf(note, command.splitBeat - note.startBeat, rightDuration, targetNoteId));
    }

    return { status: 'ready', left: leftNotes, right: rightNotes };
}

type SplitEventRow = { id: string; beat: number };

/**
 * Rows that are messages to a per-channel state machine, not values of a lane. A lane's last value says
 * nothing of the state the machine is in (the Null RPN comes after the data entry it closes), so the cut
 * carries the state itself: `declare` returns the rows, on the right clip's origin, that bring a fresh machine
 * to the state the rows before the cut leave, and any that must precede the rows after the cut.
 */
type StateMessageCarry<TRow extends SplitEventRow> = {
    isStateMessage: (event: TRow) => boolean;
    declare: (input: {
        /** The state messages before the cut, in beat order with source order breaking ties. */
        before: readonly TRow[];
        existingRightEvents: readonly TRow[];
        /** The rows after the cut, rebased onto the right clip's origin. */
        moved: readonly TRow[];
        createId: (key: string) => string;
    }) => DeclaredStateRows<TRow>;
};

type DeclaredStateRows<TRow> = {
    /** Ahead of every other row on the right clip's origin. */
    origin: TRow[];
    /** Ahead of the rows after the cut that share their beat. */
    beforeMoved: TRow[];
};

type SplitEventsInput<TRow extends SplitEventRow> = {
    events: TRow[];
    command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }>;
    existingRightEvents: readonly TRow[];
    /** Rows that share a key share one controller lane; the lane's value in force at the cut is carried per key. */
    laneKey: (event: TRow) => string;
    /**
     * Whether the rows carried onto the right clip's origin keep the order they were recorded in (by beat, rows on
     * one beat in source order) rather than the order their lanes first appear. A player that reads the last of them that reaches a note needs it (pitch
     * bend, whose lanes overlap); a controller lane's carry is the only one of its lane.
     */
    carriesInRecordedOrder?: boolean;
    idPrefix: string;
    stateMessages?: StateMessageCarry<TRow>;
};

type SplitEventsResult<TRow extends SplitEventRow> =
    | { status: 'rejected' }
    | {
          status: 'ready';
          left: TRow[];
          right: TRow[];
          /** The source rows before the cut whose values the right clip opens with, as the source holds them. */
          carriedFromBefore: TRow[];
          /** The rows after the cut, rebased onto the right clip's origin. */
          moved: TRow[];
      };

/** What the right clip's bend lane takes from the cut: the rows it carries onto its origin, and the rows after it. */
type RightClipBends = {
    carried: readonly CarriedBendRecording[];
    moved: readonly MidiPitchBend[];
    onCarriedBendBeats?: (beats: number[]) => void;
};

function placeDeclaration(
    messages: readonly ChannelRegisteredParameterMessage[],
    beat: number,
    createId: (index: number) => string
): MidiCC[] {
    return messages.map(({ channel, controller, value }, index) => ({
        id: createId(index),
        controller,
        value,
        beat,
        channel,
    }));
}

function placePlacedMessages(
    messages: readonly PlacedCarriedBendRangeMessage[],
    createId: (index: number) => string
): MidiCC[] {
    return messages.map(({ channel, controller, value, beat }, index) => ({
        id: createId(index),
        controller,
        value,
        beat,
        channel,
    }));
}

/**
 * The origin rows that declare, per channel, the registered-parameter state the control changes before the
 * cut leave, so the right clip's bend range and selection are those of the source at the cut. A channel whose
 * state the target already opens on keeps its own, as a lane starting at the origin does.
 *
 * A bend carried onto the origin was read, in the source, under the state it was recorded in; on the right clip
 * it is an ordinary row at the origin. Its channel is therefore brought to that state on the origin, after the
 * declaration, and back to the state at the cut just after the origin (`reconcileCarriedBendRanges`,
 * `carriedBendReturnBeat`), unless a row of the right clip's own addresses the channel on its origin.
 */
function declareRegisteredParameterRows(
    { before, existingRightEvents, moved, createId }: Parameters<StateMessageCarry<MidiCC>['declare']>[0],
    bends: RightClipBends
): DeclaredStateRows<MidiCC> {
    const owned = new Set(
        existingRightEvents
            .filter((event) => event.beat === 0 && isRegisteredParameterController(event.controller))
            .map((event) => event.channel)
    );
    const target = before.filter((event) => !owned.has(event.channel));
    const declaration = reconcileRegisteredParameterMessages({ current: [], target });
    const head: EditedClipHead = { beat: 0, bends: bends.moved, controlChanges: moved };
    const indexedCarried = bends.carried
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => !owned.has(entry.channel));
    const carried = reconcileCarriedBendRanges({
        opening: declaration,
        before: target,
        carried: indexedCarried.map(({ entry }) => entry),
        head,
    });
    const carriedBendBeats = bends.carried.map(() => 0);
    for (const [filteredIndex, { index }] of indexedCarried.entries()) {
        const beat = carried.carriedBeats[filteredIndex];
        if (beat !== undefined) {
            carriedBendBeats[index] = beat;
        }
    }
    bends.onCarriedBendBeats?.(carriedBendBeats);
    const placedOnHead = placePlacedMessages(carried.onHead, (index) => createId(`rpn-carried-${index}`));
    const placedAfterHead = placePlacedMessages(carried.afterHead, (index) => createId(carriedBendReturnIdKey(index)));
    return {
        origin: [
            ...placeDeclaration(declaration, 0, (index) => createId(`rpn-${index}`)),
            ...placedOnHead.filter((row) => row.beat === 0),
        ],
        beforeMoved: [...placedOnHead.filter((row) => row.beat > 0), ...placedAfterHead],
    };
}

function registeredParameterCarry(bends: RightClipBends): StateMessageCarry<MidiCC> {
    return {
        isStateMessage: (event) => isRegisteredParameterController(event.controller),
        declare: (input) => declareRegisteredParameterRows(input, bends),
    };
}

function inRecordedOrder<TCarry extends { event: { beat: number }; sourceIndex: number }>(
    carries: readonly TCarry[]
): TCarry[] {
    return carries.toSorted(
        (left, right) => left.event.beat - right.event.beat || left.sourceIndex - right.sourceIndex
    );
}

/**
 * Partitions recorded controller events at the cut the way notes are: the left
 * clip keeps what precedes the kept range, the deleted window is dropped, and
 * the right clip takes what follows rebased onto its own origin. Every lane
 * whose value in force at the cut was set earlier starts the right clip with
 * that value, so a held pedal or bend keeps sounding across the cut. The
 * messages of a state machine (`stateMessages`) are carried as the state they
 * leave instead, since the last value of each of their lanes does not say it.
 *
 * Retention first, on top of the stored-position distribution: an event inside
 * a played window stays whole on the source clip in its own coordinates,
 * mirroring the notes path (#5112), so a comped pass's controllers act within
 * the windows the resolver plays. The distribution below still runs, so the
 * right fragment keeps its rebased copy and the carried-at-origin lanes.
 *
 * Right-clip ids derive from the target clip id and the source row's index, so
 * the same command on the same state yields the same ids without the replay
 * plan that note identities need.
 */
function splitSourceEvents<TRow extends SplitEventRow>({
    events,
    command,
    existingRightEvents,
    laneKey,
    carriesInRecordedOrder = false,
    idPrefix,
    stateMessages,
}: SplitEventsInput<TRow>): SplitEventsResult<TRow> {
    const keptEnd = command.discardBeforeBeat ?? command.splitBeat;
    const left: TRow[] = [];
    const moved: TRow[] = [];
    const stateBefore: TRow[] = [];
    const inForceAtCut = new Map<string, { event: TRow; sourceIndex: number }>();
    const createRightId = (key: number | string) => `${idPrefix}:${command.targetClipId}:${key}`;

    for (const [sourceIndex, event] of events.entries()) {
        if (!Number.isFinite(event.beat)) {
            return { status: 'rejected' };
        }
        const retained = command.retainOnSourceWindows?.some(
            (window) => event.beat >= window.start && event.beat < window.end
        );
        // A controller row is instantaneous, so retention keeps the whole row
        // and the left-keep clause needs no slice companion — one exclusive push.
        if (retained || event.beat < keptEnd) {
            left.push(event);
        }
        if (event.beat < command.splitBeat) {
            if (stateMessages?.isStateMessage(event)) {
                stateBefore.push(event);
                continue;
            }
            const current = inForceAtCut.get(laneKey(event));
            if (!current || current.event.beat <= event.beat) {
                inForceAtCut.set(laneKey(event), { event, sourceIndex });
            }
            continue;
        }

        const rebasedBeat = event.beat - command.splitBeat;
        if (!Number.isFinite(rebasedBeat)) {
            return { status: 'rejected' };
        }
        moved.push({ ...event, id: createRightId(sourceIndex), beat: rebasedBeat });
    }

    const lanesStartingAtOrigin = new Set(
        [...existingRightEvents, ...moved].filter((event) => event.beat === 0).map(laneKey)
    );
    const declared = stateMessages?.declare({
        before: stateBefore.toSorted((first, second) => first.beat - second.beat),
        existingRightEvents,
        moved,
        createId: createRightId,
    }) ?? { origin: [], beforeMoved: [] };
    const carries = [...inForceAtCut].flatMap(([key, carry]) => (lanesStartingAtOrigin.has(key) ? [] : [carry]));
    const orderedCarries = carriesInRecordedOrder ? inRecordedOrder(carries) : carries;
    const carriedFromBefore = orderedCarries.map(({ event }) => event);
    const carried = orderedCarries.map(({ event, sourceIndex }) => ({
        ...event,
        id: createRightId(sourceIndex),
        beat: 0,
    }));

    return {
        status: 'ready',
        left: left.length === events.length ? events : left,
        right: [...declared.origin, ...carried, ...declared.beforeMoved, ...moved],
        carriedFromBefore,
        moved,
    };
}

/** The right clip gets an entry only when it received events, so a split never mints an empty lane. */
function placeSplitEvents<TRow extends SplitEventRow>(
    eventsByClipId: Record<string, TRow[]>,
    command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }>,
    existingRightEvents: readonly TRow[],
    split: { left: TRow[]; right: TRow[] }
): Record<string, TRow[]> {
    const next = { ...eventsByClipId, [command.sourceClipId]: split.left };
    if (split.right.length > 0) {
        next[command.targetClipId] = [...existingRightEvents, ...split.right];
    }
    return next;
}

/**
 * A looping source's cut (`copiesLoopMaterial`): the target holds every source
 * row unchanged but for its id, so the loop the source plays is the loop the
 * fragment plays, and the source keeps every row of its loop. Each note copy
 * draws its id from the replay plan as a split's right half does; controller
 * and bend copies take ids from the target clip and the source row's index.
 */
function copyLoopMaterial(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }>,
    cursor: IdentityCursor
): TransformCommandResult {
    const sourceNotes = state.notesByClipId[command.sourceClipId] ?? [];
    const sourceControlChanges = state.ccByClipId[command.sourceClipId] ?? [];
    const sourcePitchBends = state.pitchBendByClipId[command.sourceClipId] ?? [];
    let nextState = state;

    if (sourceNotes.length > 0) {
        const copies: MidiNote[] = [];
        for (const [sourceNoteIndex, note] of sourceNotes.entries()) {
            const targetNoteId = takeTargetNoteId(cursor, {
                role: 'split-right',
                sourceClipId: command.sourceClipId,
                sourceNoteId: note.id,
                sourceNoteIndex,
                targetClipId: command.targetClipId,
            });
            if (!targetNoteId) {
                return { status: 'rejected', state };
            }
            copies.push({ ...note, id: targetNoteId });
        }
        const existingTargetNotes = state.notesByClipId[command.targetClipId] ?? [];
        nextState = {
            ...nextState,
            notesByClipId: {
                ...nextState.notesByClipId,
                [command.targetClipId]: [...existingTargetNotes, ...copies],
            },
        };
    }
    if (sourceControlChanges.length > 0) {
        const existingTargetEvents = state.ccByClipId[command.targetClipId] ?? [];
        nextState = {
            ...nextState,
            ccByClipId: {
                ...nextState.ccByClipId,
                [command.targetClipId]: [
                    ...existingTargetEvents,
                    ...cloneControllerEvents(sourceControlChanges, 'cc-split', command.targetClipId),
                ],
            },
        };
    }
    if (sourcePitchBends.length > 0) {
        const existingTargetEvents = state.pitchBendByClipId[command.targetClipId] ?? [];
        nextState = {
            ...nextState,
            pitchBendByClipId: {
                ...nextState.pitchBendByClipId,
                [command.targetClipId]: [
                    ...existingTargetEvents,
                    ...cloneControllerEvents(sourcePitchBends, 'pb-split', command.targetClipId),
                ],
            },
        };
    }

    return { status: 'ready', hasChanges: true, state: nextState };
}

function applyCarriedBendBeats(right: MidiPitchBend[], count: number, beats: readonly number[]): MidiPitchBend[] {
    if (beats.length === 0) {
        return right;
    }
    return right.map((bend, index) => {
        const beat = beats[index];
        if (beat !== undefined && index < count) {
            return { ...bend, beat };
        }
        return bend;
    });
}

function transformSplit(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }>,
    cursor: IdentityCursor
): TransformCommandResult {
    if (!Number.isFinite(command.splitBeat)) {
        return { status: 'rejected', state };
    }
    if (command.discardBeforeBeat !== undefined && !Number.isFinite(command.discardBeforeBeat)) {
        return { status: 'rejected', state };
    }
    if (
        command.retainOnSourceWindows?.some(
            (window) => !Number.isFinite(window.start) || !Number.isFinite(window.end) || window.start >= window.end
        )
    ) {
        return { status: 'rejected', state };
    }

    const sourceNotes = state.notesByClipId[command.sourceClipId] ?? [];
    const sourceControlChanges = state.ccByClipId[command.sourceClipId] ?? [];
    const sourcePitchBends = state.pitchBendByClipId[command.sourceClipId] ?? [];
    if (sourceNotes.length === 0 && sourceControlChanges.length === 0 && sourcePitchBends.length === 0) {
        return { status: 'ready', hasChanges: false, state };
    }
    if (command.copiesLoopMaterial === true) {
        return copyLoopMaterial(state, command, cursor);
    }

    let nextState = state;

    if (sourceNotes.length > 0) {
        const notes = splitSourceNotes(sourceNotes, command, cursor);
        if (notes.status === 'rejected') {
            return { status: 'rejected', state };
        }
        const existingRightNotes = state.notesByClipId[command.targetClipId] ?? [];
        nextState = {
            ...nextState,
            notesByClipId: {
                ...nextState.notesByClipId,
                [command.sourceClipId]: notes.left,
                [command.targetClipId]: [...existingRightNotes, ...notes.right],
            },
        };
    }

    // The bends split first: the controllers declare the range a bend carried onto the origin was recorded under.
    const existingRightPitchBends = state.pitchBendByClipId[command.targetClipId] ?? [];
    const pitchBends = splitSourceEvents({
        events: sourcePitchBends,
        command,
        existingRightEvents: existingRightPitchBends,
        laneKey: pitchBendLaneKey,
        carriesInRecordedOrder: true,
        idPrefix: 'pb-split',
    });
    if (pitchBends.status === 'rejected') {
        return { status: 'rejected', state };
    }

    let carriedBendBeats: number[] = [];
    if (sourceControlChanges.length > 0) {
        const existingRightEvents = state.ccByClipId[command.targetClipId] ?? [];
        const controlChanges = splitSourceEvents({
            events: sourceControlChanges,
            command,
            existingRightEvents,
            laneKey: (event) => `${event.channel}:${event.controller}`,
            idPrefix: 'cc-split',
            stateMessages: registeredParameterCarry({
                carried: pitchBends.carriedFromBefore.map(({ channel, beat }) => ({ channel, recordedBeat: beat })),
                moved: pitchBends.moved,
                onCarriedBendBeats: (beats) => {
                    carriedBendBeats = beats;
                },
            }),
        });
        if (controlChanges.status === 'rejected') {
            return { status: 'rejected', state };
        }
        nextState = {
            ...nextState,
            ccByClipId: placeSplitEvents(nextState.ccByClipId, command, existingRightEvents, controlChanges),
        };
    }

    if (sourcePitchBends.length > 0) {
        const rightPitchBends = applyCarriedBendBeats(
            pitchBends.right,
            pitchBends.carriedFromBefore.length,
            carriedBendBeats
        );
        nextState = {
            ...nextState,
            pitchBendByClipId: placeSplitEvents(nextState.pitchBendByClipId, command, existingRightPitchBends, {
                ...pitchBends,
                right: rightPitchBends,
            }),
        };
    }

    return { status: 'ready', hasChanges: true, state: nextState };
}

function createDuplicateClone(note: MidiNote, id: string): MidiNote {
    const velocity = readDuplicateVelocity(note);
    const clone: MidiNote = {
        id,
        pitch: Math.round(clampMidiData7(note.pitch)),
        startBeat: note.startBeat,
        duration: Math.max(0.0625, note.duration),
        velocity: Math.round(clampVelocity(velocity)),
        probability: note.probability ?? DEFAULT_NOTE_PROBABILITY,
    };

    if (note.pressure !== undefined) {
        clone.pressure = note.pressure;
    }
    if (note.slide !== undefined) {
        clone.slide = note.slide;
    }
    if (note.pitchBend !== undefined) {
        clone.pitchBend = note.pitchBend;
    }
    if (note.pitchBendRangeSemitones !== undefined) {
        clone.pitchBendRangeSemitones = note.pitchBendRangeSemitones;
    }
    if (note.channel !== undefined) {
        clone.channel = note.channel;
    }
    if (note.articulation !== undefined) {
        clone.articulation = note.articulation;
    }
    if (note.expression !== undefined) {
        clone.expression = note.expression;
    }
    if (note.recordingPassIndex !== undefined) {
        clone.recordingPassIndex = note.recordingPassIndex;
    }

    return clone;
}

function readDuplicateVelocity(note: { velocity?: number }): number {
    return note.velocity ?? DEFAULT_NOTE_VELOCITY;
}

function transformCopy(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'copy-notes' }>,
    cursor: IdentityCursor
): TransformCommandResult {
    const sourceNotes = state.notesByClipId[command.sourceClipId] ?? [];
    const sourceControlChanges = state.ccByClipId[command.sourceClipId] ?? [];
    const sourcePitchBends = state.pitchBendByClipId[command.sourceClipId] ?? [];
    if (sourceNotes.length === 0 && sourceControlChanges.length === 0 && sourcePitchBends.length === 0) {
        return { status: 'ready', hasChanges: false, state };
    }

    let nextState = state;

    if (sourceNotes.length > 0) {
        const clones: MidiNote[] = [];
        for (const [sourceNoteIndex, note] of sourceNotes.entries()) {
            const request: MidiGeneratedNoteIdentityRequest = {
                role: 'duplicate-clone',
                sourceClipId: command.sourceClipId,
                sourceNoteId: note.id,
                sourceNoteIndex,
                targetClipId: command.targetClipId,
            };
            const targetNoteId = takeTargetNoteId(cursor, request);
            if (!targetNoteId) {
                return { status: 'rejected', state };
            }
            clones.push(createDuplicateClone(note, targetNoteId));
        }

        const existingTargetNotes = state.notesByClipId[command.targetClipId] ?? [];
        nextState = {
            ...nextState,
            notesByClipId: {
                ...nextState.notesByClipId,
                [command.targetClipId]: [...existingTargetNotes, ...clones],
            },
        };
    }

    if (sourceControlChanges.length > 0) {
        const existingTargetEvents = state.ccByClipId[command.targetClipId] ?? [];
        nextState = {
            ...nextState,
            ccByClipId: {
                ...nextState.ccByClipId,
                [command.targetClipId]: [
                    ...existingTargetEvents,
                    ...cloneControllerEvents(sourceControlChanges, 'cc-dup', command.targetClipId),
                ],
            },
        };
    }

    if (sourcePitchBends.length > 0) {
        const existingTargetEvents = state.pitchBendByClipId[command.targetClipId] ?? [];
        nextState = {
            ...nextState,
            pitchBendByClipId: {
                ...nextState.pitchBendByClipId,
                [command.targetClipId]: [
                    ...existingTargetEvents,
                    ...cloneControllerEvents(sourcePitchBends, 'pb-dup', command.targetClipId),
                ],
            },
        };
    }

    return { status: 'ready', hasChanges: true, state: nextState };
}

/**
 * Copies keep source row order. Ids derive from the target clip id and the
 * source row's index, so the same command on the same state yields the same
 * ids and an undo/redo replay needs no id plan beyond the note identities.
 */
function cloneControllerEvents<TRow extends SplitEventRow>(
    events: readonly TRow[],
    idPrefix: string,
    targetClipId: string
): TRow[] {
    return events.map((event, sourceIndex) => ({ ...event, id: `${idPrefix}:${targetClipId}:${sourceIndex}` }));
}

function transformRemoval(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'remove-clips' }>
): TransformCommandResult {
    const clipIds = new Set(command.clipIds);
    let hasMatch = false;
    for (const clipId of clipIds) {
        if (
            Object.hasOwn(state.notesByClipId, clipId) ||
            Object.hasOwn(state.ccByClipId, clipId) ||
            Object.hasOwn(state.pitchBendByClipId, clipId)
        ) {
            hasMatch = true;
            break;
        }
    }
    if (!hasMatch) {
        return { status: 'ready', hasChanges: false, state };
    }

    const notesByClipId = { ...state.notesByClipId };
    const ccByClipId = { ...state.ccByClipId };
    const pitchBendByClipId = { ...state.pitchBendByClipId };
    for (const clipId of clipIds) {
        delete notesByClipId[clipId];
        delete ccByClipId[clipId];
        delete pitchBendByClipId[clipId];
    }

    return {
        status: 'ready',
        hasChanges: true,
        state: { ...state, notesByClipId, ccByClipId, pitchBendByClipId },
    };
}

function collectExistingNoteIds(state: MidiGlobalTimeState): Set<string> {
    const noteIds = new Set<string>();
    for (const notes of Object.values(state.notesByClipId)) {
        for (const note of notes) {
            noteIds.add(note.id);
        }
    }
    return noteIds;
}

export function transformMidiGlobalTimeState({
    state,
    commands,
    targetNoteIds,
}: TransformMidiGlobalTimeStateInput): TransformMidiGlobalTimeStateResult {
    const cursor: IdentityCursor = {
        requests: [],
        targetNoteIds,
        usedNoteIds: collectExistingNoteIds(state),
    };
    let nextState = state;
    let hasChanges = false;

    for (const command of commands) {
        let transformed: TransformCommandResult;
        if (command.type === 'shift') {
            transformed = transformShift(nextState, command);
        } else if (command.type === 'split-notes') {
            transformed = transformSplit(nextState, command, cursor);
        } else if (command.type === 'remove-clips') {
            transformed = transformRemoval(nextState, command);
        } else {
            transformed = transformCopy(nextState, command, cursor);
        }

        if (transformed.status === 'rejected') {
            return {
                status: 'rejected',
                hasChanges: false,
                state,
                identityRequests: cursor.requests,
            };
        }

        hasChanges = hasChanges || transformed.hasChanges;
        nextState = transformed.state;
    }

    if (targetNoteIds && targetNoteIds.length !== cursor.requests.length) {
        return {
            status: 'rejected',
            hasChanges: false,
            state,
            identityRequests: cursor.requests,
        };
    }

    return {
        status: 'ready',
        hasChanges,
        state: nextState,
        identityRequests: cursor.requests,
    };
}
