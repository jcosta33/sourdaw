import { sanitizeMixerSnapshotState } from '../../models/MixerSnapshotState';
import { mixerSnapshotStore } from '../../stores/mixerSnapshotStore';

export function hydrateMixerSnapshots(value: unknown): void {
    mixerSnapshotStore.set(sanitizeMixerSnapshotState(value));
}
