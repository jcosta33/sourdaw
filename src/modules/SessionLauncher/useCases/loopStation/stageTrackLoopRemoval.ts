import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { committedLoopStationStore } from '../../stores/committedLoopStationStore';

import { stopLoopsForRemovedTrack } from './stopLoopsForRemovedTrack';

export function stageTrackLoopRemoval(trackId: string): () => void {
    const root = captureProjectRootIdentity();
    const current = committedLoopStationStore.value?.slots ?? [];
    const slots = current.filter((slot) => slot.trackId !== trackId);
    if (slots.length !== current.length) {
        committedLoopStationStore.set({ slots });
    }
    return () => {
        if (root === captureProjectRootIdentity()) {
            stopLoopsForRemovedTrack({ trackId });
        }
    };
}
