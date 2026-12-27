import { createMidiNote } from '../../models/MidiNote';
import { transformMidiGlobalTimeState } from '../../services/transformMidiGlobalTimeState';

import { createMidiGlobalTimeCommands } from './midiGlobalTimeCommands';
import { midiGlobalTimeOperationValidation } from './midiGlobalTimeOperationValidation';
import { midiTimeStateCodec } from './midiTimeStateCodec';

import type { MidiGeneratedNoteIdentityRequest } from '../../services/midiGlobalTimeStateTypes';
import type { MidiStoreState } from '../../stores/midiStore';
import type { IndexedMidiClip, MidiGlobalTimeReplayPlan } from './midiGlobalTimeOperationValidation';

export type MidiTimeStateSnapshot = NonNullable<ReturnType<typeof midiTimeStateCodec.encodeState>>;

export type MidiGlobalTimeStateRestorePlan = {
    version: 1;
    expected: MidiTimeStateSnapshot;
    replacement: MidiTimeStateSnapshot;
};

export type MidiGlobalTimeStateSnapshots = {
    inversePlan: MidiGlobalTimeStateRestorePlan;
    nextValueSnapshot: MidiTimeStateSnapshot;
    preparedValueSnapshot: MidiTimeStateSnapshot;
};

export type PreparedMidiGlobalTimeState = {
    status: 'ready' | 'rejected';
    hasChanges: boolean;
    nextState: MidiStoreState | null;
    replayPlan: MidiGlobalTimeReplayPlan;
};

export type TransactionPhase = 'prepared' | 'publishing' | 'applied' | 'closed';

const EMPTY_REPLAY_PLAN: MidiGlobalTimeReplayPlan = { version: 1, notes: [] };

function hasCompleteOwnership(state: MidiStoreState, clipsById: ReadonlyMap<string, IndexedMidiClip>): boolean {
    const dataMaps = [state.notesByClipId, state.ccByClipId, state.pitchBendByClipId];
    for (const dataMap of dataMaps) {
        for (const clipId of Object.keys(dataMap)) {
            if (!clipsById.has(clipId)) {
                return false;
            }
        }
    }
    return true;
}

function allocateReplayPlan(requests: readonly MidiGeneratedNoteIdentityRequest[]): MidiGlobalTimeReplayPlan {
    const notes = requests.map((request) => ({
        ...request,
        targetNoteId: createMidiNote(0, 0, 0).id,
    }));
    return { version: 1, notes };
}

function rejectPreparation(): PreparedMidiGlobalTimeState {
    return { status: 'rejected', hasChanges: false, nextState: null, replayPlan: EMPTY_REPLAY_PLAN };
}

function prepareState(preparedState: MidiStoreState | null, input: unknown): PreparedMidiGlobalTimeState {
    if (!preparedState) {
        return rejectPreparation();
    }

    const validatedInput = midiGlobalTimeOperationValidation.validateInput(input);
    if (!validatedInput || !hasCompleteOwnership(preparedState, validatedInput.clipsById)) {
        return rejectPreparation();
    }

    const commands = createMidiGlobalTimeCommands(preparedState, validatedInput);
    if (!commands) {
        return rejectPreparation();
    }

    const planned = transformMidiGlobalTimeState({ state: preparedState, commands });
    if (planned.status === 'rejected') {
        return rejectPreparation();
    }

    let replayPlan: MidiGlobalTimeReplayPlan;
    if (validatedInput.suppliedReplayPlan === undefined) {
        replayPlan = allocateReplayPlan(planned.identityRequests);
    } else {
        if (
            !midiGlobalTimeOperationValidation.isValidReplayPlan(
                validatedInput.suppliedReplayPlan,
                planned.identityRequests
            )
        ) {
            return rejectPreparation();
        }
        replayPlan = validatedInput.suppliedReplayPlan;
    }

    const targetNoteIds = replayPlan.notes.map((note) => note.targetNoteId);
    const transformed = transformMidiGlobalTimeState({ state: preparedState, commands, targetNoteIds });
    if (transformed.status === 'rejected') {
        return rejectPreparation();
    }

    return {
        status: 'ready',
        hasChanges: transformed.hasChanges,
        nextState: transformed.state,
        replayPlan,
    };
}

function isPublishingPhase(phase: TransactionPhase): boolean {
    return phase === 'publishing';
}

function createStateSnapshots(
    expectedState: MidiStoreState,
    replacementState: MidiStoreState
): MidiGlobalTimeStateSnapshots | null {
    const expected = midiTimeStateCodec.encodeState(expectedState);
    const replacement = midiTimeStateCodec.encodeState(replacementState);
    if (!expected || !replacement) {
        return null;
    }

    return {
        inversePlan: {
            version: 1,
            expected,
            replacement,
        },
        nextValueSnapshot: expected,
        preparedValueSnapshot: replacement,
    };
}

function matchesReferenceAndValue(
    currentState: MidiStoreState | null,
    expectedReference: MidiStoreState,
    expectedValueSnapshot: MidiTimeStateSnapshot
): boolean {
    if (currentState !== expectedReference) {
        return false;
    }

    return midiTimeStateCodec.stateMatchesSnapshot(currentState, expectedValueSnapshot);
}

export const midiGlobalTimeStatePreparation = {
    prepareState,
    rejectPreparation,
    createStateSnapshots,
    matchesReferenceAndValue,
    isPublishingPhase,
};
