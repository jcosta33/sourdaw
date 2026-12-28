import { mixerSnapshotStore, sanitizeMixerSnapshotState } from '../../stores/mixerSnapshotStore';

export function hydrateMixerSnapshots(value: unknown): void {
    mixerSnapshotStore.set(sanitizeMixerSnapshotState(value));
}
