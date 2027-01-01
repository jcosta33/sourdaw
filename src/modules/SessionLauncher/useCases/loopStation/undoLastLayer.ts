import { committedLoopStationStore } from '../../stores/committedLoopStationStore';
import { loopStationStore } from '../../stores/loopStationStore';

import { executeLoopSlotGesture } from './executeLoopSlotGesture';
import { stopLoopSlotAudio } from './stopLoopSlotAudio';

export function undoLastLayer(slotId: string): Promise<void> {
    const state = loopStationStore.value;
    const pad = state?.slots.find((candidate) => candidate.id === slotId);
    const layer = pad?.layers.at(-1);
    if (!state || !pad || pad.overdubHistory || !layer || layer.mixedOverdub) {
        return Promise.resolve();
    }
    const committed = committedLoopStationStore.value?.slots.find((candidate) => candidate.id === slotId);
    if (committed) {
        return executeLoopSlotGesture({ kind: 'clear', slotId, expectedBufferId: committed.audioBufferId });
    }

    // Runtime-only layers have no mixed PCM owner in the root.
    const layers = pad.layers.slice(0, -1);
    const {
        audioBufferId: _bufferId,
        overdubFeedback: _overdubFeedback,
        recordedBeatsPerBar: _recordedBeatsPerBar,
        ...metadata
    } = pad;
    const next = layers.length > 0 ? { ...pad, layers } : { ...metadata, layers, state: 'empty' as const };
    if (layers.length === 0) {
        stopLoopSlotAudio(slotId, true);
    }
    loopStationStore.set({
        ...state,
        slots: state.slots.map((candidate) => (candidate === pad ? next : candidate)),
    });
    return Promise.resolve();
}
