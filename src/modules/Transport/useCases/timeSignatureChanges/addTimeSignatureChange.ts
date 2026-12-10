import { addTimeSignatureChangeTo } from '../../models/TimeSignatureChangeEdits';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';

export function addTimeSignatureChange(beat: number, numerator: number, denominator: number): void {
    const state = timeSignatureMapStore.value;
    if (!state) {
        return;
    }
    timeSignatureMapStore.set({
        ...state,
        changes: addTimeSignatureChangeTo(state.changes, beat, numerator, denominator),
    });
}
