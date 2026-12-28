import { type MixerSnapshot } from '../../../models/MixerSnapshotTypes';
import { getTrackState } from '../../../repositories/track/getTrackState';
import { mixerSnapshotStore } from '../../../stores/mixerSnapshotStore';

import { captureMixerChannel } from '../captureMixerChannel';

export function saveMixerSnapshot(name: string): MixerSnapshot | null {
    const state = getTrackState();
    const current = mixerSnapshotStore.value;
    if (!state || !current) {
        return null;
    }

    const snapshot: MixerSnapshot = {
        id: `snap-${crypto.randomUUID()}`,
        name,
        createdAt: Date.now(),
        channels: state.tracks.map(captureMixerChannel),
    };

    mixerSnapshotStore.set({ snapshots: [...current.snapshots, snapshot] });
    return snapshot;
}
