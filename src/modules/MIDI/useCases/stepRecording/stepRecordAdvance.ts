import { stepRecordStore } from '../../stores/stepRecordStore';

import { getStepLengthBeats } from './getStepLengthBeats';

export function stepRecordAdvance(): void {
    const state = stepRecordStore.value;
    if (!state || !state.active) {
        return;
    }

    stepRecordStore.set({
        ...state,
        currentBeat: state.currentBeat + getStepLengthBeats(),
    });
}
