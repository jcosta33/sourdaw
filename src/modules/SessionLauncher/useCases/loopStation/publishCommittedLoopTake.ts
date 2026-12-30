import { executeAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { readCommittedLoopStation } from '#/utils/loopStationProjectData';

import { loopStationTakePublications, type LoopStationTakePublication } from '../../stores/loopStationTakePublications';

export async function publishCommittedLoopTake(take: LoopStationTakePublication): Promise<void> {
    const root = captureProjectRootIdentity();
    const token = crypto.randomUUID();
    loopStationTakePublications.set(token, take);
    try {
        await executeAppAction(
            { type: 'editLoopStationSlot', payload: { kind: 'completeTake', slotId: take.slot.id, token } },
            {
                skipUndo: true,
                skipMacroRecording: true,
                shouldCommit: () => {
                    if (captureProjectRootIdentity() !== root || !take.isCurrent()) {
                        return false;
                    }
                    const authority = readCommittedLoopStation(getCrdtDoc(DOC_PREFIX_ROOT)?.loopStation);
                    const slot = authority.slots.find(({ id }) => id === take.slot.id);
                    return slot?.audioBufferId === take.previousBufferId;
                },
            }
        );
    } finally {
        loopStationTakePublications.delete(token);
    }
}
