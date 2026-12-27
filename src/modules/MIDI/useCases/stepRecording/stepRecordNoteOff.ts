import { stepRecordStore } from '../../stores/stepRecordStore';

import { getStepLengthBeats } from './getStepLengthBeats';

export function stepRecordNoteOff(pitch: number): void {
    const state = stepRecordStore.value;
    if (!state || !state.active || !state.activeNotes.has(pitch)) {
        return;
    }

    const nextActive = new Set(state.activeNotes);
    nextActive.delete(pitch);

    // Advance cursor if all notes released and advance-on-off enabled
    let nextBeat = state.currentBeat;
    if (state.advanceOnNoteOff && nextActive.size === 0 && state.activeNotes.size > 0) {
        nextBeat += getStepLengthBeats();
    }

    stepRecordStore.set({
        ...state,
        activeNotes: nextActive,
        currentBeat: nextBeat,
    });
}
