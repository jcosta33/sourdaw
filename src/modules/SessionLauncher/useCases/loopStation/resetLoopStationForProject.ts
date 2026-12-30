import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { loopStationRuntimeRoot } from '../../stores/loopStationRuntimeRoot';
import { loopStationStore } from '../../stores/loopStationStore';

import { loopSlotAudio } from './loopSlotAudio';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function resetLoopStationForProject(): void {
    loopStationRuntimeRoot.current = captureProjectRootIdentity();
    for (const slotId of loopSlotAudio.keys()) {
        stopLoopSlotAudio(slotId, true);
    }
    const state = loopStationStore.value;
    if (state) {
        loopStationStore.set({ ...state, slots: [], activeScene: 0, armed: false });
    }
}
