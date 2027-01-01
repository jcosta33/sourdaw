import { type Device, resolveEligibleDeviceWriteTarget, type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    captureDevicePatchCommitValidation,
    getValueWhenDeviceParameterIsAbsent,
} from '#/modules/Arrangement/useCases';
import { type captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { DEFAULT_PATCH } from '../../models/ProofPatch';
import { getProofPatchParameterValues } from '../../services/getProofPatchParameterValues';
import { getProofState, updateProofPatch } from '../../stores/proofStore';

import { decodeProofPatchKeys } from './decodeProofPatchKeys';
import { sendProofParam } from './helpers';
import { proofPatchProjection } from './reconcileProofPatch';

export type Baseline = { present: boolean; value: number | undefined };
export type RuntimeAuthority = ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority>;
export type PatchCommitValidation = NonNullable<ReturnType<typeof captureDevicePatchCommitValidation>>;
export type TrackedParamWrite = {
    paramId: string;
    value: number;
    expectedValuePresent: boolean;
    expectedValue?: number;
};

export type ParamOrigin = {
    trackId: string;
    deviceId: string;
    root: string;
    deviceIds: readonly string[];
    frozen: Track['frozen'];
    authority: PatchCommitValidation;
};

export type HeldPreview = {
    token: symbol;
    paramId: string;
    groupKey: string;
    baseline: Baseline;
    absentValue: number;
    previewValue: number;
    origin: ParamOrigin;
    runtime: RuntimeAuthority;
};

const DEFAULT_PARAMETER_VALUES = getProofPatchParameterValues(DEFAULT_PATCH);
const latestPreviewTokenByDevice = new Map<string, Map<string, symbol>>();
const supersededLocallyTokens = new Set<symbol>();
const queuedHeldByDevice = new Map<string, Set<ReadonlyMap<string, HeldPreview>>>();

function findOwner(trackId: string, deviceId: string): { track: Track; device: Device } | undefined {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    return track && device?.type === 'proof' ? { track, device } : undefined;
}

function capture(deviceId: string): { origin: ParamOrigin; device: Device } | undefined {
    const root = captureProjectRootIdentity();
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    const found = target.status === 'eligible' ? findOwner(target.trackId, deviceId) : undefined;
    if (!found) {
        return undefined;
    }
    const authority = captureDevicePatchCommitValidation({
        trackId: found.track.id,
        deviceId,
        parameterIds: [],
        requireCurrentProjection: true,
    });
    if (!authority) {
        return undefined;
    }
    return {
        origin: {
            trackId: found.track.id,
            deviceId,
            root,
            deviceIds: found.track.devices.map((candidate) => candidate.id),
            frozen: found.track.frozen,
            authority,
        },
        device: found.device,
    };
}

function matchesCurrent(origin: ParamOrigin): Device | undefined {
    if (captureProjectRootIdentity() !== origin.root) {
        return undefined;
    }
    const target = resolveEligibleDeviceWriteTarget(origin.deviceId);
    if (target.status !== 'eligible' || target.trackId !== origin.trackId) {
        return undefined;
    }
    const found = findOwner(origin.trackId, origin.deviceId);
    if (!found || found.track.frozen !== origin.frozen) {
        return undefined;
    }
    const sameOrder =
        origin.deviceIds.length === found.track.devices.length &&
        origin.deviceIds.every((id, index) => id === found.track.devices[index]?.id);
    return sameOrder && origin.authority.matchesCommittedParameters({}) ? found.device : undefined;
}

function readBaseline(saved: Readonly<Record<string, number>>, paramId: string): Baseline {
    const present = Object.hasOwn(saved, paramId);
    return { present, value: present ? saved[paramId] : undefined };
}

function readAbsentValue(device: Device, paramId: string): number {
    return (
        getValueWhenDeviceParameterIsAbsent({
            deviceType: device.type,
            paramId,
            savedValues: device.parameterValues,
        }) ??
        DEFAULT_PARAMETER_VALUES[paramId] ??
        0
    );
}

function heldIsCurrent(held: HeldPreview, device: Device): boolean {
    if (!matchesCurrent(held.origin) || (!isSupersededLocally(held) && !held.runtime.canCommit())) {
        return false;
    }
    const present = Object.hasOwn(device.parameterValues, held.paramId);
    if (present !== held.baseline.present) {
        return false;
    }
    if (present) {
        return Object.is(device.parameterValues[held.paramId], held.baseline.value);
    }
    return Object.is(held.absentValue, readAbsentValue(device, held.paramId));
}

function isSameProjectRoot(origin: ParamOrigin): boolean {
    return captureProjectRootIdentity() === origin.root;
}

function setLatestPreviewToken(deviceId: string, paramId: string, token: symbol): void {
    let deviceTokens = latestPreviewTokenByDevice.get(deviceId);
    if (!deviceTokens) {
        deviceTokens = new Map();
        latestPreviewTokenByDevice.set(deviceId, deviceTokens);
    }
    const existingToken = deviceTokens.get(paramId);
    if (existingToken && existingToken !== token) {
        supersededLocallyTokens.add(existingToken);
    }
    deviceTokens.set(paramId, token);
}

function retireLatestTokens(deviceId: string, entries: Iterable<HeldPreview>): void {
    const deviceTokens = latestPreviewTokenByDevice.get(deviceId);
    if (!deviceTokens) {
        return;
    }
    for (const held of entries) {
        if (
            deviceTokens.get(held.paramId) === held.token ||
            !proofPatchProjection.isPreviewHeld(deviceId, held.paramId)
        ) {
            deviceTokens.delete(held.paramId);
        }
    }
    if (deviceTokens.size === 0) {
        latestPreviewTokenByDevice.delete(deviceId);
    }
}

function isSupersededLocally(held: HeldPreview): boolean {
    return supersededLocallyTokens.has(held.token);
}

function registerQueuedHeld(deviceId: string, takenHeld: ReadonlyMap<string, HeldPreview>): void {
    if (takenHeld.size === 0) {
        return;
    }
    let deviceQueue = queuedHeldByDevice.get(deviceId);
    if (!deviceQueue) {
        deviceQueue = new Set();
        queuedHeldByDevice.set(deviceId, deviceQueue);
    }
    deviceQueue.add(takenHeld);
}

function unregisterQueuedHeld(deviceId: string, takenHeld: ReadonlyMap<string, HeldPreview>): void {
    const deviceQueue = queuedHeldByDevice.get(deviceId);
    if (!deviceQueue) {
        return;
    }
    deviceQueue.delete(takenHeld);
    if (deviceQueue.size === 0) {
        queuedHeldByDevice.delete(deviceId);
    }
}

function matchesCommittedExpectation(
    baseline: Baseline,
    expectedPresent: boolean,
    expectedValue: number | undefined
): boolean {
    if (baseline.present !== expectedPresent) {
        return false;
    }
    if (expectedPresent) {
        return Object.is(baseline.value, expectedValue);
    }
    return true;
}

function advanceBaselineMap(map: ReadonlyMap<string, HeldPreview> | undefined, write: TrackedParamWrite): void {
    if (!map) {
        return;
    }
    const held = map.get(write.paramId);
    if (held && matchesCommittedExpectation(held.baseline, write.expectedValuePresent, write.expectedValue)) {
        held.baseline = { present: true, value: write.value };
    }
}

function advanceQueuedBaselines(input: {
    deviceId: string;
    ownTakenHeld: ReadonlyMap<string, HeldPreview>;
    activePreviews: ReadonlyMap<string, HeldPreview> | undefined;
    writes: readonly TrackedParamWrite[];
}): void {
    const { deviceId, ownTakenHeld, activePreviews, writes } = input;
    const queuedMaps = queuedHeldByDevice.get(deviceId);
    for (const write of writes) {
        advanceBaselineMap(activePreviews, write);
        if (!queuedMaps) {
            continue;
        }
        for (const queuedMap of queuedMaps) {
            if (queuedMap !== ownTakenHeld) {
                advanceBaselineMap(queuedMap, write);
            }
        }
    }
}

function restoreOrReleaseForOrigin(origin: ParamOrigin, entries: ReadonlyMap<string, HeldPreview>): void {
    if (isSameProjectRoot(origin)) {
        restoreHeld(origin.deviceId, entries, findOwner(origin.trackId, origin.deviceId)?.device);
    } else {
        releaseHeld(origin.deviceId, entries.values());
    }
    retireLatestTokens(origin.deviceId, entries.values());
}

function resetTracking(): void {
    latestPreviewTokenByDevice.clear();
    supersededLocallyTokens.clear();
    queuedHeldByDevice.clear();
}

function releaseHeld(deviceId: string, entries: Iterable<HeldPreview>): void {
    for (const held of entries) {
        supersededLocallyTokens.delete(held.token);
        proofPatchProjection.releasePreview(deviceId, held.paramId, held.token);
        held.runtime.release();
    }
}

function restoreSingleHeldEntry(
    deviceId: string,
    held: HeldPreview,
    device: Device | undefined,
    saved: Readonly<Record<string, number>>
): boolean {
    supersededLocallyTokens.delete(held.token);
    const ownsLiveRuntime = held.runtime.isCurrent();
    proofPatchProjection.releasePreview(deviceId, held.paramId, held.token);
    if (!ownsLiveRuntime && proofPatchProjection.isPreviewHeld(deviceId, held.paramId)) {
        held.runtime.release();
        return false;
    }
    const savedValue = Object.hasOwn(saved, held.paramId) ? saved[held.paramId] : undefined;
    const restored = savedValue ?? (device ? readAbsentValue(device, held.paramId) : held.absentValue);
    try {
        if (!Object.is(held.previewValue, restored) && held.runtime.isCurrent() && held.runtime.canCommit()) {
            sendProofParam(deviceId, held.paramId, restored, held.runtime.owner);
        }
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Proof parameter preview could not be restored', 'error');
    } finally {
        held.runtime.release();
    }
    return true;
}

function restoreHeld(
    deviceId: string,
    entries: ReadonlyMap<string, HeldPreview>,
    device: Device | undefined
): void {
    const saved = device?.parameterValues ?? {};
    const keysToRestore = new Set<string>();
    for (const held of entries.values()) {
        if (restoreSingleHeldEntry(deviceId, held, device, saved)) {
            keysToRestore.add(held.paramId);
        }
    }
    if (keysToRestore.size === 0) {
        return;
    }
    const restoredDelta = decodeProofPatchKeys({
        values: saved,
        keys: keysToRestore,
        currentPatch: getProofState(deviceId).patch,
    });
    if (Object.keys(restoredDelta).length > 0) {
        updateProofPatch({ deviceId, patch: restoredDelta, preservePresetId: true });
    }
}

export const proofParamOrigin = {
    findOwner,
    capture,
    matchesCurrent,
    isSameProjectRoot,
    readBaseline,
    readAbsentValue,
    heldIsCurrent,
    releaseHeld,
    restoreHeld,
    setLatestPreviewToken,
    retireLatestTokens,
    isSupersededLocally,
    registerQueuedHeld,
    unregisterQueuedHeld,
    advanceQueuedBaselines,
    restoreOrReleaseForOrigin,
    resetTracking,
};
