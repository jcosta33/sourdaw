import { transformMidiGlobalTimeCopy } from './transformMidiGlobalTimeCopy';
import { transformMidiGlobalTimeRemoval } from './transformMidiGlobalTimeRemoval';
import { transformMidiGlobalTimeShift } from './transformMidiGlobalTimeShift';
import { transformMidiGlobalTimeSplit } from './transformMidiGlobalTimeSplit';

import type {
    IdentityCursor,
    MidiGlobalTimeState,
    TransformCommandResult,
    TransformMidiGlobalTimeStateInput,
    TransformMidiGlobalTimeStateResult,
} from './midiGlobalTimeStateTypes';

export type {
    MidiGeneratedNoteIdentityRequest,
    MidiGlobalTimeCommand,
    MidiGlobalTimeShiftClip,
    MidiGlobalTimeState,
} from './midiGlobalTimeStateTypes';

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
            transformed = transformMidiGlobalTimeShift(nextState, command);
        } else if (command.type === 'split-notes') {
            transformed = transformMidiGlobalTimeSplit(nextState, command, cursor);
        } else if (command.type === 'remove-clips') {
            transformed = transformMidiGlobalTimeRemoval(nextState, command);
        } else {
            transformed = transformMidiGlobalTimeCopy(nextState, command, cursor);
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
