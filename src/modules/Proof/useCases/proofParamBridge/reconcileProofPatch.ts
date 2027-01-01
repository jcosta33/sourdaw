import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/stores';

import { DEFAULT_PATCH, type ProofPatch } from '../../models/ProofPatch';
import { getRestoredProofChainOrder } from '../../services/getRestoredProofChainOrder';
import { getProofState, updateProofPatch } from '../../stores/proofStore';

import { decodeProofPatchKeys } from './decodeProofPatchKeys';
import { bridges } from './helpers';
import { sendProofChainOrder } from './sendProofChainOrder';

type ParamRecord = { present: boolean; value: number | undefined };
type ChainOrder = ProofPatch['chainOrder'];

const CHAIN_ORDER_PARAM_IDS = [
    'chain_order_0',
    'chain_order_1',
    'chain_order_2',
    'chain_order_3',
    'chain_order_4',
] as const;

const DYN_XOVER_PARAM_IDS = ['dyn_xover0', 'dyn_xover1', 'dyn_xover2'] as const;

const SCALAR_PARAM_IDS = [
    'input_gain',
    'output_gain',
    'eq_bypass',
    'dyn_bypass',
    'img_bypass',
    'img_auto_mono_bass',
    'img_mono_bass_freq',
    'exc_bypass',
    'lim_bypass',
    'lim_release',
    'dither_mode',
    'dither_bits',
] as const;

const EQ_FIELDS = ['freq', 'gain', 'q', 'type', 'channel', 'enabled'] as const;
const DYN_FIELDS = ['threshold', 'ratio', 'attack', 'release', 'knee', 'makeup', 'auto_makeup', 'bypass'] as const;
const EXC_FIELDS = ['type', 'drive', 'blend', 'enabled'] as const;

function buildTrackedPatchParamIds(): readonly string[] {
    const ids: string[] = [...SCALAR_PARAM_IDS];
    for (let index = 0; index < DEFAULT_PATCH.eqBands.length; index++) {
        for (const field of EQ_FIELDS) {
            ids.push(`eq_band${index}_${field}`);
        }
    }
    ids.push(...DYN_XOVER_PARAM_IDS);
    for (let index = 0; index < DEFAULT_PATCH.dynBands.length; index++) {
        for (const field of DYN_FIELDS) {
            ids.push(`dyn_band${index}_${field}`);
        }
    }
    for (let index = 0; index < DEFAULT_PATCH.imgBandWidth.length; index++) {
        ids.push(`img_width${index}`);
    }
    for (let index = 0; index < DEFAULT_PATCH.excBands.length; index++) {
        for (const field of EXC_FIELDS) {
            ids.push(`exc_band${index}_${field}`);
        }
    }
    ids.push(...CHAIN_ORDER_PARAM_IDS);
    return ids;
}

const TRACKED_PATCH_PARAM_IDS: readonly string[] = buildTrackedPatchParamIds();

const heldPreviewTokensByDevice = new Map<string, Map<string, Set<symbol>>>();
const reconciledDevices = new Set<string>();
const lastSyncedChainOrderByDevice = new Map<string, ChainOrder>();

function holdPreview(deviceId: string, paramId: string, token: symbol): void {
    let deviceMap = heldPreviewTokensByDevice.get(deviceId);
    if (!deviceMap) {
        deviceMap = new Map();
        heldPreviewTokensByDevice.set(deviceId, deviceMap);
    }
    let tokens = deviceMap.get(paramId);
    if (!tokens) {
        tokens = new Set();
        deviceMap.set(paramId, tokens);
    }
    tokens.add(token);
}

function releasePreview(deviceId: string, paramId: string, token: symbol): void {
    const deviceMap = heldPreviewTokensByDevice.get(deviceId);
    const tokens = deviceMap?.get(paramId);
    if (!deviceMap || !tokens) {
        return;
    }
    tokens.delete(token);
    if (tokens.size === 0) {
        deviceMap.delete(paramId);
    }
    if (deviceMap.size === 0) {
        heldPreviewTokensByDevice.delete(deviceId);
    }
}

function isPreviewHeld(deviceId: string, paramId: string): boolean {
    return (heldPreviewTokensByDevice.get(deviceId)?.get(paramId)?.size ?? 0) > 0;
}

function hasHeldPreview(deviceId: string): boolean {
    return (heldPreviewTokensByDevice.get(deviceId)?.size ?? 0) > 0;
}

function consumeReconciledFlag(deviceId: string): boolean {
    return reconciledDevices.delete(deviceId);
}

function readProofOwner(deviceId: string) {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return undefined;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === target.trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    return track && device?.type === 'proof' ? { track, device } : undefined;
}

function readTrackedSnapshot(values: Readonly<Record<string, number>>): Map<string, ParamRecord> {
    const snapshot = new Map<string, ParamRecord>();
    for (const paramId of TRACKED_PATCH_PARAM_IDS) {
        snapshot.set(paramId, {
            present: Object.hasOwn(values, paramId),
            value: values[paramId],
        });
    }
    return snapshot;
}

function sameRecord(left: ParamRecord | undefined, right: ParamRecord | undefined): boolean {
    return left?.present === right?.present && Object.is(left?.value, right?.value);
}

function sameChainOrder(left: readonly number[], right: readonly number[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function resolveChainOrder(values: Record<string, number>): ChainOrder | null {
    if (CHAIN_ORDER_PARAM_IDS.every((key) => !Object.hasOwn(values, key))) {
        return [...DEFAULT_PATCH.chainOrder];
    }
    return getRestoredProofChainOrder(values);
}

function collectChangedKeys(
    deviceId: string,
    previous: Map<string, ParamRecord>,
    next: Map<string, ParamRecord>
): { projectedKeys: Set<string>; chainOrderChanged: boolean } {
    const projectedKeys = new Set<string>();
    let chainOrderChanged = false;
    for (const paramId of TRACKED_PATCH_PARAM_IDS) {
        if (sameRecord(previous.get(paramId), next.get(paramId))) {
            continue;
        }
        if (paramId.startsWith('chain_order_')) {
            chainOrderChanged = true;
        } else if (!isPreviewHeld(deviceId, paramId)) {
            projectedKeys.add(paramId);
        }
    }
    if (DYN_XOVER_PARAM_IDS.some((key) => isPreviewHeld(deviceId, key))) {
        for (const key of DYN_XOVER_PARAM_IDS) {
            projectedKeys.delete(key);
        }
    }
    return { projectedKeys, chainOrderChanged };
}

function projectCommittedUpdate({
    deviceId,
    nextValues,
    projectedKeys,
    chainOrderChanged,
    committedChainOrder,
}: {
    deviceId: string;
    nextValues: Record<string, number>;
    projectedKeys: ReadonlySet<string>;
    chainOrderChanged: boolean;
    committedChainOrder: ChainOrder;
}): ChainOrder {
    const currentPatch = getProofState(deviceId).patch;
    const delta = decodeProofPatchKeys({ values: nextValues, keys: projectedKeys, currentPatch });
    let nextCommittedOrder = committedChainOrder;
    let chainOrderToSend: ChainOrder | null = null;

    if (chainOrderChanged && !CHAIN_ORDER_PARAM_IDS.some((key) => isPreviewHeld(deviceId, key))) {
        const nextChainOrder = resolveChainOrder(nextValues);
        if (nextChainOrder && !sameChainOrder(nextChainOrder, committedChainOrder)) {
            nextCommittedOrder = nextChainOrder;
            if (!sameChainOrder(nextChainOrder, currentPatch.chainOrder)) {
                delta.chainOrder = nextChainOrder;
            }
            chainOrderToSend = nextChainOrder;
        }
    }

    if (Object.keys(delta).length > 0) {
        updateProofPatch({ deviceId, patch: delta });
        reconciledDevices.add(deviceId);
    }
    if (chainOrderToSend) {
        lastSyncedChainOrderByDevice.set(deviceId, chainOrderToSend);
        sendProofChainOrder(deviceId, chainOrderToSend);
    }
    return nextCommittedOrder;
}

function projectInitialPatch(
    deviceId: string,
    parameterValues: Record<string, number>,
    committedChainOrder: ChainOrder
): void {
    const anyXoverHeld = DYN_XOVER_PARAM_IDS.some((key) => isPreviewHeld(deviceId, key));
    const initialKeys = new Set(
        TRACKED_PATCH_PARAM_IDS.filter((paramId) => {
            if (paramId.startsWith('chain_order_') || isPreviewHeld(deviceId, paramId)) {
                return false;
            }
            return !(anyXoverHeld && paramId.startsWith('dyn_xover'));
        })
    );
    const currentPatch = getProofState(deviceId).patch;
    const initialDelta = decodeProofPatchKeys({ values: parameterValues, keys: initialKeys, currentPatch });
    const anyOrderHeld = CHAIN_ORDER_PARAM_IDS.some((key) => isPreviewHeld(deviceId, key));
    if (!anyOrderHeld && !sameChainOrder(committedChainOrder, currentPatch.chainOrder)) {
        initialDelta.chainOrder = committedChainOrder;
    }
    if (Object.keys(initialDelta).length > 0) {
        updateProofPatch({ deviceId, patch: initialDelta, preservePresetId: true });
    }
}

type PatchProjection = {
    stop: () => void;
    readOwner: () => ReturnType<typeof readProofOwner>;
};

const scopes = new Map<string, PatchProjection>();

function stop(deviceId: string): void {
    const scope = scopes.get(deviceId);
    if (scope) {
        scopes.delete(deviceId);
        scope.stop();
    }
    reconciledDevices.delete(deviceId);
    lastSyncedChainOrderByDevice.delete(deviceId);
}

function reset(): void {
    for (const deviceId of [...scopes.keys()]) {
        stop(deviceId);
    }
    heldPreviewTokensByDevice.clear();
    reconciledDevices.clear();
    lastSyncedChainOrderByDevice.clear();
}

function createOwnerReader(deviceId: string, trackId: string, projectIdentity: string) {
    let bridge = bridges.get(deviceId);
    return function readOwner() {
        const registeredBridge = bridges.get(deviceId);
        if (captureProjectIdentity() !== projectIdentity || (bridge && bridge !== registeredBridge)) {
            return undefined;
        }
        const current = readProofOwner(deviceId);
        if (current?.track.id !== trackId) {
            return undefined;
        }
        bridge ??= registeredBridge;
        return current;
    };
}

function ensure(deviceId: string): PatchProjection | undefined {
    const existing = scopes.get(deviceId);
    if (existing?.readOwner()) {
        return existing;
    }
    stop(deviceId);
    const owner = readProofOwner(deviceId);
    if (!owner) {
        return undefined;
    }
    const readOwner = createOwnerReader(deviceId, owner.track.id, captureProjectIdentity());
    let committed = readTrackedSnapshot(owner.device.parameterValues);
    let committedChainOrder = resolveChainOrder(owner.device.parameterValues) ?? [...DEFAULT_PATCH.chainOrder];

    const unsubscribe = trackStore.subscribe(() => {
        const current = readOwner();
        if (!current) {
            stop(deviceId);
            return;
        }
        const nextValues = current.device.parameterValues;
        const next = readTrackedSnapshot(nextValues);
        const { projectedKeys, chainOrderChanged } = collectChangedKeys(deviceId, committed, next);
        committed = next;
        committedChainOrder = projectCommittedUpdate({
            deviceId,
            nextValues,
            projectedKeys,
            chainOrderChanged,
            committedChainOrder,
        });
    });

    const scope: PatchProjection = { readOwner, stop: unsubscribe };
    scopes.set(deviceId, scope);
    projectInitialPatch(deviceId, owner.device.parameterValues, committedChainOrder);
    return scope;
}

export const proofPatchProjection = {
    get: (deviceId: string) => scopes.get(deviceId),
    ensure,
    stop,
    reset,
    holdPreview,
    releasePreview,
    isPreviewHeld,
    hasHeldPreview,
    consumeReconciledFlag,
    hasSyncedChainOrder: (deviceId: string, order: readonly number[]) => {
        const synced = lastSyncedChainOrderByDevice.get(deviceId);
        return synced !== undefined && sameChainOrder(synced, order);
    },
};
