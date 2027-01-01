import { DEFAULT_NOTE_PROBABILITY } from '#/utils/midiData';

import { midiGlobalTimeEvents } from './midiGlobalTimeEvents';
import { pitchBendLaneKey } from './pitchBendLaneKey';
import { sliceMidiNoteExtent } from './sliceMidiNoteExtent';
import {
    registeredParameterCarry,
    type RetainedWindowCarry,
    type SplitEventsResult,
    splitSourceEvents,
} from './splitSourceMidiEvents';

import type { MidiCC, MidiNote, MidiPitchBend } from '../models/MidiNote';
import type {
    IdentityCursor,
    MidiGeneratedNoteIdentityRequest,
    MidiGlobalTimeCommand,
    MidiGlobalTimeState,
    SplitNotesResult,
    TransformCommandResult,
} from './midiGlobalTimeStateTypes';

type SplitNotesCommand = Extract<MidiGlobalTimeCommand, { type: 'split-notes' }>;
type SplitNotesWithDiscardCommand = SplitNotesCommand & { discardBeforeBeat: number };
type ReadyPitchBends = Extract<SplitEventsResult<MidiPitchBend>, { status: 'ready' }>;

type SplitNotesContext = {
    cursor: IdentityCursor;
    leftNotes: MidiNote[];
    rightNotes: MidiNote[];
};

type SplitNoteInput = {
    note: MidiNote;
    sourceNoteIndex: number;
    noteEnd: number;
    retained: boolean;
    command: SplitNotesCommand;
    context: SplitNotesContext;
};

type DiscardedSplitNotesContext = SplitNotesContext & {
    command: SplitNotesWithDiscardCommand;
};

type DiscardedSplitNoteInput = Omit<SplitNoteInput, 'command' | 'context'> & {
    context: DiscardedSplitNotesContext;
};

type SplitRightHalfInput = {
    note: MidiNote;
    sourceNoteIndex: number;
    fromOffset: number;
    duration: number;
    command: SplitNotesCommand;
    context: SplitNotesContext;
};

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

function isRetainedOnSource(note: MidiNote, noteEnd: number, command: SplitNotesCommand): boolean {
    return (
        command.retainOnSourceWindows?.some((window) => note.startBeat < window.end && noteEnd > window.start) ?? false
    );
}

function appendSplitRightHalf(input: SplitRightHalfInput): boolean {
    const { note, sourceNoteIndex, fromOffset, duration, command, context } = input;
    if (!Number.isFinite(duration)) {
        return false;
    }
    const request: MidiGeneratedNoteIdentityRequest = {
        role: 'split-right',
        sourceClipId: command.sourceClipId,
        sourceNoteId: note.id,
        sourceNoteIndex,
        targetClipId: command.targetClipId,
    };
    const targetNoteId = midiGlobalTimeEvents.takeTargetNoteId(context.cursor, request);
    if (!targetNoteId) {
        return false;
    }
    context.rightNotes.push(createSplitRightHalf(note, fromOffset, duration, targetNoteId));
    return true;
}

function rebaseRightNote(note: MidiNote, splitBeat: number, context: SplitNotesContext): boolean {
    const rebasedStartBeat = note.startBeat - splitBeat;
    if (!Number.isFinite(rebasedStartBeat)) {
        return false;
    }
    context.rightNotes.push({ ...note, startBeat: rebasedStartBeat });
    return true;
}

function splitDiscardedLeftOverlap(input: DiscardedSplitNoteInput): boolean {
    const { note, sourceNoteIndex, noteEnd, retained, context } = input;
    const command = context.command;
    const leftDuration = command.discardBeforeBeat - note.startBeat;
    if (!Number.isFinite(leftDuration)) {
        return false;
    }
    if (!retained) {
        context.leftNotes.push(sliceMidiNoteExtent(note, { fromOffset: 0, duration: leftDuration }));
    }
    if (noteEnd <= command.splitBeat) {
        return true;
    }
    return appendSplitRightHalf({
        note,
        sourceNoteIndex,
        fromOffset: command.splitBeat - note.startBeat,
        duration: noteEnd - command.splitBeat,
        command,
        context,
    });
}

function splitDiscardedNote(input: DiscardedSplitNoteInput): boolean {
    const { note, sourceNoteIndex, noteEnd, retained, context } = input;
    const command = context.command;
    if (noteEnd <= command.discardBeforeBeat) {
        if (!retained) {
            context.leftNotes.push(note);
        }
        return true;
    }
    if (note.startBeat < command.discardBeforeBeat) {
        return splitDiscardedLeftOverlap(input);
    }
    if (note.startBeat >= command.splitBeat) {
        return rebaseRightNote(note, command.splitBeat, context);
    }
    if (noteEnd > command.splitBeat) {
        return appendSplitRightHalf({
            note,
            sourceNoteIndex,
            fromOffset: command.splitBeat - note.startBeat,
            duration: noteEnd - command.splitBeat,
            command,
            context,
        });
    }
    return true;
}

function splitDiscardedNotes(
    sourceNotes: readonly MidiNote[],
    command: SplitNotesWithDiscardCommand,
    context: SplitNotesContext
): boolean {
    const discardContext: DiscardedSplitNotesContext = { ...context, command };
    for (const [sourceNoteIndex, note] of sourceNotes.entries()) {
        const noteEnd = note.startBeat + note.duration;
        if (!Number.isFinite(noteEnd)) {
            return false;
        }
        const retained = isRetainedOnSource(note, noteEnd, command);
        if (retained) {
            context.leftNotes.push(note);
        }
        if (!splitDiscardedNote({ note, sourceNoteIndex, noteEnd, retained, context: discardContext })) {
            return false;
        }
    }
    return true;
}

function splitBoundaryNote(input: SplitNoteInput): boolean {
    const { note, sourceNoteIndex, noteEnd, retained, command, context } = input;
    if (noteEnd <= command.splitBeat) {
        if (!retained) {
            context.leftNotes.push(note);
        }
        return true;
    }
    if (note.startBeat >= command.splitBeat) {
        return rebaseRightNote(note, command.splitBeat, context);
    }
    const leftDuration = command.splitBeat - note.startBeat;
    const rightDuration = noteEnd - command.splitBeat;
    if (!Number.isFinite(leftDuration) || !Number.isFinite(rightDuration)) {
        return false;
    }
    if (!retained) {
        context.leftNotes.push(sliceMidiNoteExtent(note, { fromOffset: 0, duration: leftDuration }));
    }
    return appendSplitRightHalf({
        note,
        sourceNoteIndex,
        fromOffset: command.splitBeat - note.startBeat,
        duration: rightDuration,
        command,
        context,
    });
}

function splitBoundaryNotes(
    sourceNotes: readonly MidiNote[],
    command: SplitNotesCommand,
    context: SplitNotesContext
): boolean {
    for (const [sourceNoteIndex, note] of sourceNotes.entries()) {
        const noteEnd = note.startBeat + note.duration;
        if (!Number.isFinite(noteEnd)) {
            return false;
        }
        const retained = isRetainedOnSource(note, noteEnd, command);
        if (retained) {
            context.leftNotes.push(note);
        }
        if (!splitBoundaryNote({ note, sourceNoteIndex, noteEnd, retained, command, context })) {
            return false;
        }
    }
    return true;
}

function splitSourceNotes(
    sourceNotes: readonly MidiNote[],
    command: SplitNotesCommand,
    cursor: IdentityCursor
): SplitNotesResult {
    const context: SplitNotesContext = { cursor, leftNotes: [], rightNotes: [] };
    const discardBeforeBeat = command.discardBeforeBeat;
    if (discardBeforeBeat !== undefined) {
        const discardCommand: SplitNotesWithDiscardCommand = { ...command, discardBeforeBeat };
        if (!splitDiscardedNotes(sourceNotes, discardCommand, context)) {
            return { status: 'rejected' };
        }
    } else if (!splitBoundaryNotes(sourceNotes, command, context)) {
        return { status: 'rejected' };
    }
    return { status: 'ready', left: context.leftNotes, right: context.rightNotes };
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
    command: SplitNotesCommand,
    cursor: IdentityCursor
): TransformCommandResult {
    const sourceNotes = state.notesByClipId[command.sourceClipId] ?? [];
    const sourceControlChanges = state.ccByClipId[command.sourceClipId] ?? [];
    const sourcePitchBends = state.pitchBendByClipId[command.sourceClipId] ?? [];
    let nextState = state;

    if (sourceNotes.length > 0) {
        const copies: MidiNote[] = [];
        for (const [sourceNoteIndex, note] of sourceNotes.entries()) {
            const targetNoteId = midiGlobalTimeEvents.takeTargetNoteId(cursor, {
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
                    ...midiGlobalTimeEvents.cloneControllerEvents(
                        sourceControlChanges,
                        'cc-split',
                        command.targetClipId
                    ),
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
                    ...midiGlobalTimeEvents.cloneControllerEvents(sourcePitchBends, 'pb-split', command.targetClipId),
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

function applyRetainedCarriedBendBeats(
    left: MidiPitchBend[],
    retainedWindows: readonly RetainedWindowCarry<MidiPitchBend>[],
    beatsByWindow: ReadonlyMap<number, readonly number[]>
): MidiPitchBend[] {
    if (beatsByWindow.size === 0) {
        return left;
    }
    let nextLeft: MidiPitchBend[] | undefined;
    for (const window of retainedWindows) {
        const beats = beatsByWindow.get(window.windowIndex);
        if (!beats) {
            continue;
        }
        for (const [offset, leftIndex] of window.carriedLeftIndices.entries()) {
            const beat = beats[offset];
            const current = left[leftIndex];
            if (beat === undefined || !current || current.beat === beat) {
                continue;
            }
            nextLeft ??= [...left];
            nextLeft[leftIndex] = { ...current, beat };
        }
    }
    return nextLeft ?? left;
}

type SplitCarriedBendTracking = {
    carriedBendBeats: number[];
    retainedCarriedBendBeats: Map<number, number[]>;
};

function applySplitControlChanges(
    state: MidiGlobalTimeState,
    command: SplitNotesCommand,
    sourceControlChanges: MidiCC[],
    pitchBends: ReadyPitchBends
): { state: MidiGlobalTimeState; tracking: SplitCarriedBendTracking } | null {
    const tracking: SplitCarriedBendTracking = { carriedBendBeats: [], retainedCarriedBendBeats: new Map() };
    if (sourceControlChanges.length === 0) {
        return { state, tracking };
    }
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
                tracking.carriedBendBeats = beats;
            },
            retainedWindows: pitchBends.retainedWindows.map((window) => ({
                windowIndex: window.windowIndex,
                carried: window.carriedFromBefore.map(({ channel, beat }) => ({ channel, recordedBeat: beat })),
                ownBends: window.ownRows,
            })),
            onRetainedCarriedBendBeats: (windowIndex, beats) => {
                tracking.retainedCarriedBendBeats.set(windowIndex, beats);
            },
        }),
    });
    if (controlChanges.status === 'rejected') {
        return null;
    }
    return {
        state: {
            ...state,
            ccByClipId: midiGlobalTimeEvents.placeSplitEvents(
                state.ccByClipId,
                command,
                existingRightEvents,
                controlChanges
            ),
        },
        tracking,
    };
}

function applySplitPitchBends(input: {
    state: MidiGlobalTimeState;
    command: SplitNotesCommand;
    sourcePitchBends: readonly MidiPitchBend[];
    pitchBends: ReadyPitchBends;
    existingRightPitchBends: readonly MidiPitchBend[];
    tracking: SplitCarriedBendTracking;
}): MidiGlobalTimeState {
    if (input.sourcePitchBends.length === 0) {
        return input.state;
    }
    const leftPitchBends = applyRetainedCarriedBendBeats(
        input.pitchBends.left,
        input.pitchBends.retainedWindows,
        input.tracking.retainedCarriedBendBeats
    );
    const rightPitchBends = applyCarriedBendBeats(
        input.pitchBends.right,
        input.pitchBends.carriedFromBefore.length,
        input.tracking.carriedBendBeats
    );
    return {
        ...input.state,
        pitchBendByClipId: midiGlobalTimeEvents.placeSplitEvents(
            input.state.pitchBendByClipId,
            input.command,
            input.existingRightPitchBends,
            { left: leftPitchBends, right: rightPitchBends }
        ),
    };
}

function applySplitNotes(
    state: MidiGlobalTimeState,
    command: SplitNotesCommand,
    cursor: IdentityCursor
): MidiGlobalTimeState | null {
    const sourceNotes = state.notesByClipId[command.sourceClipId] ?? [];
    if (sourceNotes.length === 0) {
        return state;
    }
    const notes = splitSourceNotes(sourceNotes, command, cursor);
    if (notes.status === 'rejected') {
        return null;
    }
    const existingRightNotes = state.notesByClipId[command.targetClipId] ?? [];
    return {
        ...state,
        notesByClipId: {
            ...state.notesByClipId,
            [command.sourceClipId]: notes.left,
            [command.targetClipId]: [...existingRightNotes, ...notes.right],
        },
    };
}

type SplitSourceEvents = {
    notes: MidiNote[];
    controlChanges: MidiCC[];
    pitchBends: MidiPitchBend[];
};

function readSplitSourceEvents(state: MidiGlobalTimeState, command: SplitNotesCommand): SplitSourceEvents {
    return {
        notes: state.notesByClipId[command.sourceClipId] ?? [],
        controlChanges: state.ccByClipId[command.sourceClipId] ?? [],
        pitchBends: state.pitchBendByClipId[command.sourceClipId] ?? [],
    };
}

function hasSplitSourceEvents(source: SplitSourceEvents): boolean {
    return source.notes.length > 0 || source.controlChanges.length > 0 || source.pitchBends.length > 0;
}

function isValidSplitCommand(command: SplitNotesCommand): boolean {
    if (!Number.isFinite(command.splitBeat)) {
        return false;
    }
    if (command.discardBeforeBeat !== undefined && !Number.isFinite(command.discardBeforeBeat)) {
        return false;
    }
    return !command.retainOnSourceWindows?.some(
        (window) => !Number.isFinite(window.start) || !Number.isFinite(window.end) || window.start >= window.end
    );
}

export function transformMidiGlobalTimeSplit(
    state: MidiGlobalTimeState,
    command: SplitNotesCommand,
    cursor: IdentityCursor
): TransformCommandResult {
    if (!isValidSplitCommand(command)) {
        return { status: 'rejected', state };
    }

    const source = readSplitSourceEvents(state, command);
    if (!hasSplitSourceEvents(source)) {
        return { status: 'ready', hasChanges: false, state };
    }
    if (command.copiesLoopMaterial === true) {
        return copyLoopMaterial(state, command, cursor);
    }

    let nextState = applySplitNotes(state, command, cursor);
    if (!nextState) {
        return { status: 'rejected', state };
    }

    // The bends split first: the controllers declare the range a bend carried onto the origin was recorded under.
    const existingRightPitchBends = state.pitchBendByClipId[command.targetClipId] ?? [];
    const pitchBends = splitSourceEvents({
        events: source.pitchBends,
        command,
        existingRightEvents: existingRightPitchBends,
        laneKey: pitchBendLaneKey,
        carriesInRecordedOrder: true,
        idPrefix: 'pb-split',
    });
    if (pitchBends.status === 'rejected') {
        return { status: 'rejected', state };
    }

    const controls = applySplitControlChanges(nextState, command, source.controlChanges, pitchBends);
    if (!controls) {
        return { status: 'rejected', state };
    }
    nextState = controls.state;

    nextState = applySplitPitchBends({
        state: nextState,
        command,
        sourcePitchBends: source.pitchBends,
        pitchBends,
        existingRightPitchBends,
        tracking: controls.tracking,
    });

    return { status: 'ready', hasChanges: true, state: nextState };
}
