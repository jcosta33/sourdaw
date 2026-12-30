import { committedLoopSlotsPort } from '#/modules/Project/ports';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';

const committedLoopSlotsProvider = {
    read: () => committedLoopStationStore.value?.slots ?? [],
    subscribe: (refresh: () => void) => committedLoopStationStore.subscribe(refresh),
};

export function configureProjectCommittedLoopSlots(): void {
    committedLoopSlotsPort.configure(committedLoopSlotsProvider);
}
