import { pushUndoEntry } from '#/modules/Command/useCases';

import { loopStationStore } from '../../stores/loopStationStore';

export function toggleArm(): void {
    const state = loopStationStore.value;
    if (!state) {
        return;
    }
    const previous = state.armed;
    const next = !previous;
    loopStationStore.set({ ...state, armed: next });

    pushUndoEntry(
        next ? 'Arm keys' : 'Disarm keys',
        () => {
            const current = loopStationStore.value;
            if (!current) {
                return;
            }
            loopStationStore.set({ ...current, armed: previous });
        },
        () => {
            const current = loopStationStore.value;
            if (!current) {
                return;
            }
            loopStationStore.set({ ...current, armed: next });
        }
    );
}
