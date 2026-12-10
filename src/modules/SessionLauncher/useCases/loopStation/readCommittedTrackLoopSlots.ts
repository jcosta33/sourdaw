import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';

export function readCommittedTrackLoopSlots(trackId: string): CommittedLoopSlot[] {
    return (committedLoopStationStore.value?.slots ?? []).filter((slot) => slot.trackId === trackId);
}
