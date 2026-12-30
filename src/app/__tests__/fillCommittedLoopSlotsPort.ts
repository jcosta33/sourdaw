import { committedLoopSlotsPort } from '#/modules/Project/ports';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';

/** The committed loop slot reader production registers, over whichever store the spec's graph holds. */
export const fillCommittedLoopSlotsPort = (): void => {
    committedLoopSlotsPort.configure({
        readSlots: () => committedLoopStationStore.value?.slots ?? [],
        subscribe: (listener) => committedLoopStationStore.subscribe(listener),
    });
};
