import { type MixerChannelSnapshot, type MixerSnapshot } from './MixerSnapshotTypes';

export type MixerSnapshotState = { snapshots: MixerSnapshot[] };

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readChannel(value: unknown): MixerChannelSnapshot | null {
    if (
        !isRecord(value) ||
        typeof value.trackId !== 'string' ||
        typeof value.gain !== 'number' ||
        !Number.isFinite(value.gain) ||
        typeof value.pan !== 'number' ||
        !Number.isFinite(value.pan) ||
        typeof value.muted !== 'boolean' ||
        typeof value.soloed !== 'boolean'
    ) {
        return null;
    }
    return { trackId: value.trackId, gain: value.gain, pan: value.pan, muted: value.muted, soloed: value.soloed };
}

function readSnapshot(value: unknown): MixerSnapshot | null {
    if (
        !isRecord(value) ||
        typeof value.id !== 'string' ||
        value.id.length === 0 ||
        typeof value.name !== 'string' ||
        typeof value.createdAt !== 'number' ||
        !Number.isFinite(value.createdAt) ||
        !Array.isArray(value.channels)
    ) {
        return null;
    }
    const channels = value.channels.map(readChannel);
    if (channels.some((channel) => channel === null)) {
        return null;
    }
    return {
        id: value.id,
        name: value.name,
        createdAt: value.createdAt,
        channels: channels.filter((channel) => channel !== null),
    };
}

export function sanitizeMixerSnapshotState(value: unknown): MixerSnapshotState {
    if (!isRecord(value) || !Array.isArray(value.snapshots)) {
        return { snapshots: [] };
    }
    const ids = new Set<string>();
    const snapshots: MixerSnapshot[] = [];
    for (const raw of value.snapshots) {
        const snapshot = readSnapshot(raw);
        if (snapshot && !ids.has(snapshot.id)) {
            ids.add(snapshot.id);
            snapshots.push(snapshot);
        }
    }
    return { snapshots };
}

export function canonicalMixerSnapshotJson(value: unknown): string {
    return JSON.stringify(value, (_key, nested: unknown) => {
        if (!isRecord(nested)) {
            return nested;
        }
        return Object.fromEntries(
            Object.keys(nested)
                .sort()
                .map((key) => [key, nested[key]])
        );
    });
}

export function isLosslessMixerSnapshotState(value: unknown): boolean {
    if (!isRecord(value) || !Array.isArray(value.snapshots)) {
        return false;
    }

    try {
        return canonicalMixerSnapshotJson(value) === canonicalMixerSnapshotJson(sanitizeMixerSnapshotState(value));
    } catch {
        return false;
    }
}
