import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { findScannedPluginForDevice } from '#/modules/PluginHost/useCases';

import { getTrackStoreState } from './getTrackStoreState';

function readNonEmptyStringProp(value: object, key: string): string | undefined {
    if (!Object.hasOwn(value, key)) {
        return undefined;
    }
    const candidate: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof candidate === 'string' && candidate !== '') {
        return candidate;
    }
    return undefined;
}

/** The id of the scanned plugin a hosted device resolves to, else the one it saved. */
function resolvedPluginId(device: {
    externalPluginId?: string;
    externalPluginPortableId?: string;
}): string | undefined {
    const scanned = (pluginScanStore.value ?? defaultPluginScanState).scannedPlugins;
    return findScannedPluginForDevice(device, scanned)?.id ?? device.externalPluginId;
}

function contractIdentityFromDeviceSnapshot(snapshot: object): string | undefined {
    const pluginId = resolvedPluginId({
        externalPluginId: readNonEmptyStringProp(snapshot, 'externalPluginId'),
        externalPluginPortableId: readNonEmptyStringProp(snapshot, 'externalPluginPortableId'),
    });
    return pluginId ?? readNonEmptyStringProp(snapshot, 'type');
}

function readOwnValue(value: unknown, key: string): unknown {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function readList(value: unknown): readonly unknown[] {
    return Array.isArray(value) ? value : [];
}

/** The device snapshots a command carries. A removed track's devices are not live until its restore runs. */
function readCarriedDeviceSnapshots(argumentsValue: Readonly<Record<string, unknown>>): unknown[] {
    const trackRestores = [argumentsValue, ...readList(argumentsValue.restores)];
    const trackDevices = trackRestores.flatMap((restore) =>
        readList(readOwnValue(readOwnValue(restore, 'trackSnapshot'), 'devices'))
    );
    return [argumentsValue.deviceSnapshot, ...trackDevices];
}

function resolveDeviceSnapshotTypes(
    argumentsValue: Readonly<Record<string, unknown>>,
    requestedIds: ReadonlySet<string>,
    resolved: Record<string, string>
): void {
    for (const snapshot of readCarriedDeviceSnapshots(argumentsValue)) {
        if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) {
            continue;
        }
        const snapshotId = readNonEmptyStringProp(snapshot, 'id');
        if (snapshotId === undefined || !requestedIds.has(snapshotId) || resolved[snapshotId] !== undefined) {
            continue;
        }
        const contractIdentity = contractIdentityFromDeviceSnapshot(snapshot);
        if (contractIdentity !== undefined) {
            resolved[snapshotId] = contractIdentity;
        }
    }
}

export function getDeviceTypesForCommandDeviceIds(input: {
    argumentsValue: Readonly<Record<string, unknown>>;
    deviceIds: readonly string[];
    operation: string;
}): Readonly<Record<string, string>> {
    const requestedIds = new Set(input.deviceIds);
    const resolved: Record<string, string> = {};
    for (const track of getTrackStoreState()?.tracks ?? []) {
        for (const device of track.devices) {
            if (requestedIds.has(device.id)) {
                resolved[device.id] = resolvedPluginId(device) ?? device.type;
            }
        }
    }
    resolveDeviceSnapshotTypes(input.argumentsValue, requestedIds, resolved);
    if (
        input.operation === 'addTrack' &&
        input.argumentsValue.kind === 'midi' &&
        typeof input.argumentsValue.initialDeviceId === 'string'
    ) {
        resolved[input.argumentsValue.initialDeviceId] = 'builtin-synth';
    }
    return resolved;
}
