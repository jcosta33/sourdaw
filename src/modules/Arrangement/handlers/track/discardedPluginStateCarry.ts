import { undoHistoryStore } from '#/modules/Command/stores';

import { type RestoreTrackPayloadSnapshot } from '../../events/arrangementTrackSnapshots';
import { type DeviceSnapshot } from '../../models/DeviceSnapshot';
import { withSaveWrittenDeviceFieldsFrom } from '../../models/SaveWrittenDeviceFields';
import { decodeTrackSnapshot } from '../../stores/trackSnapshotDecode';
import { type Track } from '../../stores/trackStore';

/** Each hosted device's save-written fields, keyed by device id. */
type DiscardedPluginStates = ReadonlyMap<string, object>;

// Held in memory only, so a reload between Undo and Redo restores the snapshot's chunk.
const discardedPluginStatesByUndoEntryId = new Map<string, DiscardedPluginStates>();

/** Drops the records of entries history no longer holds, so an undone creation never redone does not keep its chunks. */
function pruneRecordsOutsideHistory(): void {
    const history = undoHistoryStore.value;
    const past = history?.past ?? [];
    const future = history?.future ?? [];
    const liveEntryIds = new Set([...past, ...future].map((entry) => entry.id));
    for (const undoEntryId of discardedPluginStatesByUndoEntryId.keys()) {
        if (!liveEntryIds.has(undoEntryId)) {
            discardedPluginStatesByUndoEntryId.delete(undoEntryId);
        }
    }
}

/**
 * Records each hosted device's plugin state as the discard of a created track saw it.
 * The redo snapshot was captured when the track was created, and a later save's
 * non-undoable capture moved the chunk past it; the discard guard does not compare the
 * chunk, so redo must not roll it back either.
 */
export function recordDiscardedPluginStates(undoEntryId: string, tracks: readonly Track[]): void {
    recordDiscardedDevicePluginStates(
        undoEntryId,
        tracks.flatMap((track) => track.devices)
    );
}

/**
 * Records each hosted device's plugin state as a removal or preset load saw it, for a
 * restore that may carry an older snapshot: a redone device removal or preset load keeps
 * its first one, and a redone track removal keeps its old one if the fresh one is not installed.
 */
export function recordDiscardedDevicePluginStates(undoEntryId: string, devices: readonly DeviceSnapshot[]): void {
    pruneRecordsOutsideHistory();
    const states = new Map<string, object>();
    for (const device of devices) {
        if (device.externalPluginId !== undefined) {
            states.set(device.id, withSaveWrittenDeviceFieldsFrom({}, device));
        }
    }
    if (states.size === 0) {
        discardedPluginStatesByUndoEntryId.delete(undoEntryId);
        return;
    }
    discardedPluginStatesByUndoEntryId.set(undoEntryId, states);
}

function withRecordedState<TDevice extends DeviceSnapshot>(device: TDevice, states: DiscardedPluginStates): TDevice {
    const recorded = states.get(device.id);
    return recorded === undefined ? device : withSaveWrittenDeviceFieldsFrom(device, recorded);
}

/**
 * Overlays the recorded plugin states onto a redo's restore snapshots. The record stays:
 * materialization runs before the redo is admitted, so a refused or rolled-back redo
 * must find it again on retry. `forgetDiscardedPluginStates` drops it once a redo commits.
 */
export function overlayDiscardedPluginStates(
    undoEntryId: string,
    restores: readonly Pick<RestoreTrackPayloadSnapshot, 'trackSnapshot'>[]
): void {
    const states = discardedPluginStatesByUndoEntryId.get(undoEntryId);
    if (states === undefined) {
        return;
    }
    for (const restore of restores) {
        const track = decodeTrackSnapshot(restore.trackSnapshot);
        if (track) {
            const overlaid: Track = {
                ...track,
                devices: track.devices.map((device) => withRecordedState(device, states)),
            };
            restore.trackSnapshot = overlaid;
        }
    }
}

export function forgetDiscardedPluginStates(undoEntryId: string): void {
    discardedPluginStatesByUndoEntryId.delete(undoEntryId);
}

/**
 * The device snapshots a removal's restore carries, with the recorded plugin states
 * overlaid. Like `overlayDiscardedPluginStates`, it leaves the record for a retry.
 */
export function overlayDiscardedDevicePluginStates(
    undoEntryId: string,
    devices: readonly DeviceSnapshot[]
): readonly DeviceSnapshot[] {
    const states = discardedPluginStatesByUndoEntryId.get(undoEntryId);
    if (states === undefined) {
        return devices;
    }
    return devices.map((device) => withRecordedState(device, states));
}

/** A restore's afterCommit that first drops the record it overlaid, so only a committed restore consumes it. */
export function forgettingDiscardedPluginStates(undoEntryId: string | undefined, afterCommit: () => void): () => void {
    if (undoEntryId === undefined) {
        return afterCommit;
    }
    return () => {
        forgetDiscardedPluginStates(undoEntryId);
        afterCommit();
    };
}
