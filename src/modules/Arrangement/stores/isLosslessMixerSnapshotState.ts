import { canonicalMixerSnapshotJson, sanitizeMixerSnapshotState } from '../models/MixerSnapshotState';

export function isLosslessMixerSnapshotState(value: unknown): boolean {
    if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        !('snapshots' in value) ||
        !Array.isArray(value.snapshots)
    ) {
        return false;
    }

    try {
        return canonicalMixerSnapshotJson(value) === canonicalMixerSnapshotJson(sanitizeMixerSnapshotState(value));
    } catch {
        return false;
    }
}
