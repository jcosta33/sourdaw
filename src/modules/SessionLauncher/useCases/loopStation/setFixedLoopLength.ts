import { pushUndoEntry } from '#/modules/Command/useCases';

import { loopStationStore } from '../../stores/loopStationStore';

// Rolling Record walks the selected physical bar lines synchronously.
export const MAX_FIXED_LOOP_BARS = 1024;

export function setFixedLoopLength(requestedBars: number): number {
    const state = loopStationStore.value;
    if (!state) {
        return 0;
    }
    const previous = state.fixedLoopLengthBars;
    if (!Number.isSafeInteger(requestedBars) || requestedBars > MAX_FIXED_LOOP_BARS) {
        return previous;
    }
    const bars = Math.max(0, requestedBars);
    if (previous === bars) {
        return previous;
    }
    loopStationStore.set({ ...state, fixedLoopLengthBars: bars });

    pushUndoEntry(
        'Set loop length',
        () => {
            const current = loopStationStore.value;
            if (!current) {
                return;
            }
            loopStationStore.set({ ...current, fixedLoopLengthBars: previous });
        },
        () => {
            const current = loopStationStore.value;
            if (!current) {
                return;
            }
            loopStationStore.set({ ...current, fixedLoopLengthBars: bars });
        }
    );
    return bars;
}
