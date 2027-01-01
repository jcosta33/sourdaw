import { logger } from '#/infra/logger/appLogger';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';

import { CRUMBS_PERSISTED_PARAM_IDS, type CrumbsPersistedParamId } from '../../models/CrumbsParameterMap';
import { setCrumbsParam } from '../../repositories/crumbsBridge/setCrumbsParam';
import { crumbsEngineAttachmentStore } from '../../stores/crumbsEngineAttachmentStore';
import { readCrumbsNativeLifecycle } from '../../stores/crumbsNativeLifecycleStore';
import { isCrumbsParamPreviewing, resolveCrumbsProjectParameters } from '../../stores/crumbsStore';

const CRUMBS_DEVICE_TYPE = 'builtin-crumbs';

export type SyncedCrumbsParams = Partial<Record<CrumbsPersistedParamId, number>>;

export type CrumbsParamSyncState = {
    syncedParams: Map<string, SyncedCrumbsParams>;
    pendingParamSync: Set<string>;
    needsResyncOnAttach: Set<string>;
    resyncEpoch: Map<string, number>;
};

export function createCrumbsParamSyncState(): CrumbsParamSyncState {
    return {
        syncedParams: new Map<string, SyncedCrumbsParams>(),
        pendingParamSync: new Set<string>(),
        needsResyncOnAttach: new Set<string>(),
        resyncEpoch: new Map<string, number>(),
    };
}

export function clearCrumbsParamSyncState(state: CrumbsParamSyncState): void {
    state.syncedParams.clear();
    state.pendingParamSync.clear();
    state.needsResyncOnAttach.clear();
    state.resyncEpoch.clear();
}

export function deleteCrumbsParamSyncDevice(state: CrumbsParamSyncState, deviceId: string): void {
    state.syncedParams.delete(deviceId);
    state.pendingParamSync.delete(deviceId);
    state.needsResyncOnAttach.delete(deviceId);
    state.resyncEpoch.delete(deviceId);
}

export function readCrumbsDevices(
    state: TrackStoreState | null
): ReadonlyMap<string, Readonly<Record<string, unknown>> | undefined> {
    const devices = new Map<string, Readonly<Record<string, unknown>> | undefined>();
    for (const track of state?.tracks ?? []) {
        for (const device of track.devices) {
            if (device.type === CRUMBS_DEVICE_TYPE) {
                devices.set(device.id, device.parameterValues);
            }
        }
    }
    return devices;
}

export function readCrumbsDeviceParameterValues(
    state: TrackStoreState | null,
    deviceId: string
): Readonly<Record<string, unknown>> | undefined {
    for (const track of state?.tracks ?? []) {
        for (const device of track.devices) {
            if (device.type === CRUMBS_DEVICE_TYPE && device.id === deviceId) {
                return device.parameterValues;
            }
        }
    }
    return undefined;
}

export function collectCrumbsParameterWrites(
    deviceId: string,
    resolved: Readonly<Record<CrumbsPersistedParamId, number>>,
    synced: SyncedCrumbsParams | undefined
): ReadonlyArray<readonly [CrumbsPersistedParamId, number]> {
    const writes: Array<readonly [CrumbsPersistedParamId, number]> = [];
    for (const paramId of CRUMBS_PERSISTED_PARAM_IDS) {
        if (isCrumbsParamPreviewing(deviceId, paramId)) {
            continue;
        }
        const value = resolved[paramId];
        if (synced !== undefined && synced[paramId] === value) {
            continue;
        }
        writes.push([paramId, value]);
    }
    return writes;
}

export function hasUnsyncedCrumbsParameters(
    deviceId: string,
    parameterValues: Readonly<Record<string, unknown>> | undefined,
    synced: SyncedCrumbsParams | undefined
): boolean {
    if (synced === undefined) {
        return true;
    }
    const resolved = resolveCrumbsProjectParameters(parameterValues);
    return collectCrumbsParameterWrites(deviceId, resolved, synced).length > 0;
}

export async function pushCrumbsNativeParameters(
    deviceId: string,
    paramSync: CrumbsParamSyncState,
    isCurrent: () => boolean
): Promise<void> {
    if (!isCurrent()) {
        return;
    }

    const epoch = paramSync.resyncEpoch.get(deviceId) ?? 0;
    const parameterValues = readCrumbsDeviceParameterValues(trackStore.value, deviceId);
    const resolved = resolveCrumbsProjectParameters(parameterValues);
    const previous = paramSync.syncedParams.get(deviceId);
    const writes = collectCrumbsParameterWrites(deviceId, resolved, previous);
    if (writes.length === 0) {
        if (!previous) {
            paramSync.syncedParams.set(deviceId, {});
        }
        return;
    }

    const results = await Promise.allSettled(
        writes.map(([paramId, value]) => setCrumbsParam(deviceId, paramId, value))
    );
    if (!isCurrent() || (paramSync.resyncEpoch.get(deviceId) ?? 0) !== epoch) {
        return;
    }

    const next: SyncedCrumbsParams = { ...paramSync.syncedParams.get(deviceId) };
    for (const [index, [paramId, value]] of writes.entries()) {
        const result = results[index];
        if (result?.status === 'fulfilled') {
            next[paramId] = value;
            continue;
        }
        const reason = result?.status === 'rejected' ? result.reason : 'unknown error';
        logger.warn(`[Crumbs] could not set native parameter "${paramId}" for ${deviceId}: ${String(reason)}`);
    }

    paramSync.syncedParams.set(deviceId, next);
}

export function queueCrumbsParameterSync(
    paramSync: CrumbsParamSyncState,
    deviceId: string,
    captureIsCurrent: (deviceId: string) => (() => boolean) | undefined,
    queue: (deviceId: string, work: () => Promise<void>) => void
): void {
    if (paramSync.pendingParamSync.has(deviceId)) {
        return;
    }
    const isCurrent = captureIsCurrent(deviceId);
    if (!isCurrent) {
        return;
    }
    paramSync.pendingParamSync.add(deviceId);
    queue(deviceId, async () => {
        paramSync.pendingParamSync.delete(deviceId);
        if (!isCurrent() || readCrumbsNativeLifecycle(deviceId) !== 'bound') {
            return;
        }
        await pushCrumbsNativeParameters(deviceId, paramSync, isCurrent);
    });
}

export function subscribeCrumbsAttachmentParamResync(
    paramSync: CrumbsParamSyncState,
    isLive: (deviceId: string) => boolean,
    captureIsCurrent: (deviceId: string) => (() => boolean) | undefined,
    queue: (deviceId: string, work: () => Promise<void>) => void
): () => void {
    let previouslyAttached = new Set<string>(crumbsEngineAttachmentStore.value ?? []);
    return crumbsEngineAttachmentStore.subscribe((attachedIds) => {
        const currentAttached = attachedIds ?? new Set<string>();
        for (const deviceId of previouslyAttached) {
            if (!currentAttached.has(deviceId) && isLive(deviceId)) {
                paramSync.resyncEpoch.set(deviceId, (paramSync.resyncEpoch.get(deviceId) ?? 0) + 1);
                paramSync.syncedParams.delete(deviceId);
                paramSync.needsResyncOnAttach.add(deviceId);
            }
        }
        for (const deviceId of currentAttached) {
            if (!previouslyAttached.has(deviceId) && paramSync.needsResyncOnAttach.has(deviceId)) {
                paramSync.needsResyncOnAttach.delete(deviceId);
                if (isLive(deviceId)) {
                    queueCrumbsParameterSync(paramSync, deviceId, captureIsCurrent, queue);
                }
            }
        }
        previouslyAttached = new Set(currentAttached);
    });
}
