import { stepRecordStore } from '../../stores/stepRecordStore';

import { getStepLengthBeats } from './getStepLengthBeats';

export function stepRecordRetreat(): void {
    const state = stepRecordStore.value;
    if (!state || !state.active) {
        return;
    }

    stepRecordStore.set({
        ...state,
        currentBeat: Math.max(0, state.currentBeat - getStepLengthBeats()),
    });
}
