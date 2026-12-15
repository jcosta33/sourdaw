import { timeSignatureChangesEqual } from '../../models/TimeSignatureChangeEdits';
import { type TimeSignatureChange } from '../../models/TimeSignatureMap';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';

type RestoreTimeSignatureChangesResult = 'written' | 'no-write' | 'conflict';

/**
 * Replaces the whole change list with `replacement` only while the live list is exactly `expected`,
 * so an edit made since the one being undone or redone is never overwritten.
 */
export function restoreTimeSignatureChanges(
    expected: readonly TimeSignatureChange[],
    replacement: readonly TimeSignatureChange[]
): RestoreTimeSignatureChangesResult {
    const state = timeSignatureMapStore.value;
    if (!state || !timeSignatureChangesEqual(state.changes, expected)) {
        return 'conflict';
    }
    if (timeSignatureChangesEqual(expected, replacement)) {
        return 'no-write';
    }
    timeSignatureMapStore.set({ ...state, changes: [...replacement] });
    return 'written';
}
