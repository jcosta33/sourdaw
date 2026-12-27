import { clampMidiData7, clampVelocity, DEFAULT_NOTE_PROBABILITY, DEFAULT_NOTE_VELOCITY } from '#/utils/midiData';

import { midiGlobalTimeEvents } from './midiGlobalTimeEvents';

import type { MidiCC, MidiNote, MidiPitchBend } from '../models/MidiNote';
import type {
    IdentityCursor,
    MidiGeneratedNoteIdentityRequest,
    MidiGlobalTimeCommand,
    MidiGlobalTimeState,
    TransformCommandResult,
} from './midiGlobalTimeStateTypes';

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

function appendCopiedNotes(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'copy-notes' }>,
    sourceNotes: readonly MidiNote[],
    cursor: IdentityCursor
): MidiGlobalTimeState | null {
    const clones: MidiNote[] = [];
    for (const [sourceNoteIndex, note] of sourceNotes.entries()) {
        const request: MidiGeneratedNoteIdentityRequest = {
            role: 'duplicate-clone',
            sourceClipId: command.sourceClipId,
            sourceNoteId: note.id,
            sourceNoteIndex,
            targetClipId: command.targetClipId,
        };
        const targetNoteId = midiGlobalTimeEvents.takeTargetNoteId(cursor, request);
        if (!targetNoteId) {
            return null;
        }
        clones.push(createDuplicateClone(note, targetNoteId));
    }

    const existingTargetNotes = state.notesByClipId[command.targetClipId] ?? [];
    return {
        ...state,
        notesByClipId: {
            ...state.notesByClipId,
            [command.targetClipId]: [...existingTargetNotes, ...clones],
        },
    };
}

function appendCopiedControlChanges(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'copy-notes' }>,
    sourceControlChanges: readonly MidiCC[]
): MidiGlobalTimeState {
    const existingTargetEvents = state.ccByClipId[command.targetClipId] ?? [];
    return {
        ...state,
        ccByClipId: {
            ...state.ccByClipId,
            [command.targetClipId]: [
                ...existingTargetEvents,
                ...midiGlobalTimeEvents.cloneControllerEvents(sourceControlChanges, 'cc-dup', command.targetClipId),
            ],
        },
    };
}

function appendCopiedPitchBends(
    state: MidiGlobalTimeState,
    command: Extract<MidiGlobalTimeCommand, { type: 'copy-notes' }>,
    sourcePitchBends: readonly MidiPitchBend[]
): MidiGlobalTimeState {
    const existingTargetEvents = state.pitchBendByClipId[command.targetClipId] ?? [];
    return {
        ...state,
        pitchBendByClipId: {
            ...state.pitchBendByClipId,
            [command.targetClipId]: [
                ...existingTargetEvents,
                ...midiGlobalTimeEvents.cloneControllerEvents(sourcePitchBends, 'pb-dup', command.targetClipId),
            ],
        },
    };
}

export function transformMidiGlobalTimeCopy(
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
        const notesState = appendCopiedNotes(nextState, command, sourceNotes, cursor);
        if (!notesState) {
            return { status: 'rejected', state };
        }
        nextState = notesState;
    }

    if (sourceControlChanges.length > 0) {
        nextState = appendCopiedControlChanges(nextState, command, sourceControlChanges);
    }

    if (sourcePitchBends.length > 0) {
        nextState = appendCopiedPitchBends(nextState, command, sourcePitchBends);
    }

    return { status: 'ready', hasChanges: true, state: nextState };
}
