import { removeTimeSignatureChangeFrom } from '../../models/TimeSignatureChangeEdits';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';

export function removeTimeSignatureChange(beat: number): void {
    const state = timeSignatureMapStore.value;
    if (!state) {
        return;
    }
    timeSignatureMapStore.set({ ...state, changes: removeTimeSignatureChangeFrom(state.changes, beat) });
}
