import { isCommittedLoopStation, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';

export function replaceCommittedLoopSlot(slotId: string, replacement: CommittedLoopSlot | undefined): void {
    const current = committedLoopStationStore.value?.slots ?? [];
    const slots = current.filter((slot) => slot.id !== slotId);
    if (replacement) {
        slots.push(replacement);
    }
    const next = { slots };
    if (!isCommittedLoopStation(next)) {
        throw new TypeError('Invalid replacement for the committed loop slot');
    }
    committedLoopStationStore.set(next);
}
