import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { isCommittedLoopStation, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';

import { projectCommittedLoopSlots } from './projectCommittedLoopSlots';

export function stageTrackLoopRestore(restored: CommittedLoopSlot[]): () => void {
    const root = captureProjectRootIdentity();
    const existing = committedLoopStationStore.value?.slots ?? [];
    const slots = [...existing, ...restored];
    if (!isCommittedLoopStation({ slots })) {
        throw new Error('These restored loops conflict with live project slots');
    }
    committedLoopStationStore.set({ slots });
    return () => {
        if (root === captureProjectRootIdentity()) {
            projectCommittedLoopSlots();
        }
    };
}
