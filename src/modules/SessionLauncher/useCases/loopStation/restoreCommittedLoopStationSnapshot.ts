import { readCommittedLoopStation } from '#/utils/loopStationProjectData';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';

import { projectCommittedLoopSlots } from './projectCommittedLoopSlots';

/** Restore the optional section when Project rebuilds a root from its JSON snapshot. */
export function restoreCommittedLoopStationSnapshot(value: unknown): void {
    const snapshot = readCommittedLoopStation(value);
    if (snapshot.slots.length > 0) {
        committedLoopStationStore.set(snapshot);
    }
    projectCommittedLoopSlots();
}
