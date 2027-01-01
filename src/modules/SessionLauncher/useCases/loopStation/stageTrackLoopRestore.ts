import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { isCommittedLoopStation, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';

import { projectCommittedLoopSlots } from './projectCommittedLoopSlots';

export function stageTrackLoopRestore(restored: CommittedLoopSlot[]): () => void {
    const root = captureProjectRootIdentity();
    const existing = committedLoopStationStore.value?.slots ?? [];
    const restoredNotAlreadyLive = restored.filter(
        (restoredSlot) =>
            !existing.some(
                (existingSlot) => existingSlot.id === restoredSlot.id && jsonValuesEqual(existingSlot, restoredSlot)
            )
    );
    const slots = [...existing, ...restoredNotAlreadyLive];
    if (!isCommittedLoopStation({ slots })) {
        throw new Error('These restored loops conflict with live project slots');
    }
    if (restoredNotAlreadyLive.length > 0) {
        committedLoopStationStore.set({ slots });
    }
    return () => {
        if (root === captureProjectRootIdentity()) {
            projectCommittedLoopSlots();
        }
    };
}
