import { midiStore } from '../../stores/midiStore';

import { midiGlobalTimeStatePreparation } from './midiGlobalTimeStatePreparation';
import { midiTimeStateCodec } from './midiTimeStateCodec';

import type { PrepareMidiGlobalTimeTransactionInput } from './midiGlobalTimeOperationValidation';
import type { MidiGlobalTimeStateSnapshots, TransactionPhase } from './midiGlobalTimeStatePreparation';

export function prepareMidiGlobalTimeTransaction(input: PrepareMidiGlobalTimeTransactionInput) {
    const preparedState = midiStore.value;
    let prepared = midiGlobalTimeStatePreparation.prepareState(preparedState, input);
    let stateSnapshots: MidiGlobalTimeStateSnapshots | null = null;
    if (prepared.status === 'ready' && prepared.hasChanges && preparedState && prepared.nextState) {
        stateSnapshots = midiGlobalTimeStatePreparation.createStateSnapshots(prepared.nextState, preparedState);
        if (!stateSnapshots) {
            prepared = midiGlobalTimeStatePreparation.rejectPreparation();
        }
    }
    let phase: TransactionPhase = prepared.hasChanges ? 'prepared' : 'closed';

    function apply(): boolean {
        if (phase === 'publishing') {
            return false;
        }
        if (phase !== 'prepared') {
            phase = 'closed';
            return false;
        }
        if (!preparedState || !prepared.nextState || !stateSnapshots) {
            phase = 'closed';
            return false;
        }
        if (
            !midiGlobalTimeStatePreparation.matchesReferenceAndValue(
                midiStore.value,
                preparedState,
                stateSnapshots.preparedValueSnapshot
            )
        ) {
            phase = 'closed';
            return false;
        }
        if (!midiTimeStateCodec.stateMatchesSnapshot(prepared.nextState, stateSnapshots.nextValueSnapshot)) {
            phase = 'closed';
            return false;
        }

        phase = 'publishing';
        try {
            midiStore.set(prepared.nextState);
        } catch (error) {
            phase = 'closed';
            throw error;
        }
        if (!midiGlobalTimeStatePreparation.isPublishingPhase(phase)) {
            phase = 'closed';
            return false;
        }
        if (
            !midiGlobalTimeStatePreparation.matchesReferenceAndValue(
                midiStore.value,
                prepared.nextState,
                stateSnapshots.nextValueSnapshot
            )
        ) {
            phase = 'closed';
            return false;
        }

        phase = 'applied';
        return true;
    }

    function revert(): boolean {
        if (phase === 'publishing') {
            return false;
        }
        if (phase !== 'applied') {
            phase = 'closed';
            return false;
        }
        if (!preparedState || !prepared.nextState || !stateSnapshots) {
            phase = 'closed';
            return false;
        }
        if (
            !midiGlobalTimeStatePreparation.matchesReferenceAndValue(
                midiStore.value,
                prepared.nextState,
                stateSnapshots.nextValueSnapshot
            )
        ) {
            phase = 'closed';
            return false;
        }
        if (!midiTimeStateCodec.stateMatchesSnapshot(preparedState, stateSnapshots.preparedValueSnapshot)) {
            phase = 'closed';
            return false;
        }

        phase = 'publishing';
        try {
            midiStore.set(preparedState);
        } catch (error) {
            phase = 'closed';
            throw error;
        }
        if (!midiGlobalTimeStatePreparation.isPublishingPhase(phase)) {
            phase = 'closed';
            return false;
        }

        phase = 'closed';
        return midiGlobalTimeStatePreparation.matchesReferenceAndValue(
            midiStore.value,
            preparedState,
            stateSnapshots.preparedValueSnapshot
        );
    }

    return {
        status: prepared.status,
        hasChanges: prepared.hasChanges,
        replayPlan: prepared.replayPlan,
        inversePlan: stateSnapshots?.inversePlan ?? null,
        apply,
        revert,
    };
}
