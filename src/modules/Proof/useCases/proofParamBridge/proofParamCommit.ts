import { type Device, resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction, executeUserAppActionBatch, generateGroupId } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ProofPatch } from '../../models/ProofPatch';
import { getProofState, updateProofPatch } from '../../stores/proofStore';

import { decodeProofPatchKeys } from './decodeProofPatchKeys';
import { sendProofParam } from './helpers';
import { type Baseline, type HeldPreview, type ParamOrigin, proofParamOrigin } from './proofParamOrigin';
import { proofPatchProjection } from './reconcileProofPatch';
import { sendProofChainOrder } from './sendProofChainOrder';

export type ProofParamWrite = { paramId: string; value: number };

type RawParamAction = Extract<Parameters<typeof executeUserAppAction>[0], { type: 'setDeviceParameter' }>;
type SetDeviceParameterAction = {
    type: 'setDeviceParameter';
    payload: RawParamAction['payload'] & { expectedValuePresent: boolean };
};
type ParamSettlement = { done: Promise<void>; ownerIsCurrent: () => boolean };
type CommitPlan = { status: 'invalid' } | { status: 'noop' } | { status: 'ready'; actions: SetDeviceParameterAction[] };

export type PreviewProofParamsInput = {
    deviceId: string;
    groupKey: string;
    writes: readonly ProofParamWrite[];
    patchDelta: Partial<ProofPatch>;
};

export type CommitProofParamsInput = {
    deviceId: string;
    groupKey: string;
    writes: readonly ProofParamWrite[];
    label: string;
    validateBeforeCommit?: (parameterValues: Readonly<Record<string, number>>) => boolean;
    chainOrder?: ProofPatch['chainOrder'];
    forceWriteAllKeys?: boolean;
    onCommitted?: () => void;
};

const pendingByDevice = new Map<string, ParamSettlement>();
const previewsByDevice = new Map<string, Map<string, HeldPreview>>();

function takeHeldGroup(deviceId: string, groupKey: string): Map<string, HeldPreview> {
    const devicePreviews = previewsByDevice.get(deviceId);
    const taken = new Map<string, HeldPreview>();
    if (!devicePreviews) {
        return taken;
    }
    for (const [paramId, held] of devicePreviews.entries()) {
        if (held.groupKey === groupKey) {
            taken.set(paramId, held);
            devicePreviews.delete(paramId);
        }
    }
    if (devicePreviews.size === 0) {
        previewsByDevice.delete(deviceId);
    }
    return taken;
}

function ensureHeldPreviewEntry(input: {
    deviceId: string;
    groupKey: string;
    paramId: string;
    origin: ParamOrigin;
    device: Device;
    devicePreviews: Map<string, HeldPreview>;
}): boolean {
    const { deviceId, groupKey, paramId, origin, device, devicePreviews } = input;
    const existing = devicePreviews.get(paramId);
    if (existing) {
        if (!proofParamOrigin.heldIsCurrent(existing, device)) {
            return false;
        }
        existing.groupKey = groupKey;
        return true;
    }
    const baseline = proofParamOrigin.readBaseline(device.parameterValues, paramId);
    const absentValue = proofParamOrigin.readAbsentValue(device, paramId);
    const runtime = captureDeviceParameterRuntimeWriteAuthority(origin.trackId, deviceId, paramId);
    if (!runtime.canCommit()) {
        runtime.release();
        return false;
    }
    const token = Symbol(paramId);
    proofParamOrigin.setLatestPreviewToken(deviceId, paramId, token);
    proofPatchProjection.holdPreview(deviceId, paramId, token);
    devicePreviews.set(paramId, {
        token,
        paramId,
        groupKey,
        baseline,
        absentValue,
        previewValue: baseline.present && baseline.value !== undefined ? baseline.value : absentValue,
        origin,
        runtime,
    });
    return true;
}

function preview({ deviceId, groupKey, writes, patchDelta }: PreviewProofParamsInput): void {
    const captured = proofParamOrigin.capture(deviceId);
    if (!captured) {
        const heldGroup = takeHeldGroup(deviceId, groupKey);
        proofParamOrigin.restoreHeld(deviceId, heldGroup, undefined);
        proofParamOrigin.retireLatestTokens(deviceId, heldGroup.values());
        return;
    }
    proofPatchProjection.ensure(deviceId);
    const devicePreviews = previewsByDevice.get(deviceId) ?? new Map<string, HeldPreview>();
    previewsByDevice.set(deviceId, devicePreviews);

    for (const { paramId } of writes) {
        const ok = ensureHeldPreviewEntry({
            deviceId,
            groupKey,
            paramId,
            origin: captured.origin,
            device: captured.device,
            devicePreviews,
        });
        if (!ok) {
            const heldGroup = takeHeldGroup(deviceId, groupKey);
            proofParamOrigin.restoreHeld(deviceId, heldGroup, captured.device);
            proofParamOrigin.retireLatestTokens(deviceId, heldGroup.values());
            return;
        }
    }
    try {
        for (const { paramId, value } of writes) {
            const held = devicePreviews.get(paramId);
            if (held && !Object.is(held.previewValue, value)) {
                sendProofParam(deviceId, paramId, value, held.runtime.owner);
                held.previewValue = value;
            }
        }
    } catch (error) {
        const heldGroup = takeHeldGroup(deviceId, groupKey);
        proofParamOrigin.restoreHeld(deviceId, heldGroup, captured.device);
        proofParamOrigin.retireLatestTokens(deviceId, heldGroup.values());
        throw error;
    }
    if (Object.keys(patchDelta).length > 0) {
        updateProofPatch({ deviceId, patch: patchDelta, preservePresetId: true });
    }
}

function buildSetDeviceParameterAction(input: {
    origin: ParamOrigin;
    paramId: string;
    value: number;
    baseline: Baseline;
}): SetDeviceParameterAction {
    const { origin, paramId, value, baseline } = input;
    const payload: SetDeviceParameterAction['payload'] = {
        deviceId: origin.deviceId,
        paramId,
        value,
        expectedTrackId: origin.trackId,
        expectedDeviceType: 'proof',
        expectedDeviceIds: origin.deviceIds,
        expectedTrackFrozen: origin.frozen,
        expectedValuePresent: baseline.present,
        automationRecordingPolicy: 'suppressed',
    };
    if (baseline.present) {
        payload.expectedValue = baseline.value;
    }
    return { type: 'setDeviceParameter', payload };
}

function areHeldEntriesCurrent(takenHeld: ReadonlyMap<string, HeldPreview>, liveDevice: Device): boolean {
    for (const held of takenHeld.values()) {
        if (!proofParamOrigin.heldIsCurrent(held, liveDevice)) {
            return false;
        }
    }
    return true;
}

function evaluateCandidateWrite(input: {
    origin: ParamOrigin;
    liveDevice: Device;
    paramId: string;
    value: number;
    forceWriteAllKeys: boolean;
}): { present: boolean; effectiveChange: boolean; action?: SetDeviceParameterAction } {
    const { origin, liveDevice, paramId, value, forceWriteAllKeys } = input;
    const baseline = proofParamOrigin.readBaseline(liveDevice.parameterValues, paramId);
    const effectiveBaseline = baseline.present ? baseline.value : proofParamOrigin.readAbsentValue(liveDevice, paramId);
    if (!Object.is(effectiveBaseline, value)) {
        return {
            present: baseline.present,
            effectiveChange: true,
            action: buildSetDeviceParameterAction({ origin, paramId, value, baseline }),
        };
    }
    if (forceWriteAllKeys && !baseline.present) {
        return {
            present: false,
            effectiveChange: false,
            action: buildSetDeviceParameterAction({ origin, paramId, value, baseline }),
        };
    }
    return { present: baseline.present, effectiveChange: false };
}

function isPartialLegacySet(forceWriteAllKeys: boolean | undefined, presentCount: number, totalCount: number): boolean {
    return Boolean(forceWriteAllKeys) && presentCount > 0 && presentCount < totalCount;
}

function planCommitActions(input: {
    liveDevice: Device;
    origin: ParamOrigin;
    takenHeld: ReadonlyMap<string, HeldPreview>;
    candidateValues: ReadonlyMap<string, number>;
    validateBeforeCommit?: (parameterValues: Readonly<Record<string, number>>) => boolean;
    forceWriteAllKeys?: boolean;
}): CommitPlan {
    const { liveDevice, origin, takenHeld, candidateValues, validateBeforeCommit, forceWriteAllKeys } = input;
    if (!areHeldEntriesCurrent(takenHeld, liveDevice)) {
        return { status: 'invalid' };
    }
    const mergedValues = Object.assign({}, liveDevice.parameterValues);
    let anyEffectiveChange = false;
    let presentCount = 0;
    const actions: SetDeviceParameterAction[] = [];

    for (const [paramId, value] of candidateValues.entries()) {
        mergedValues[paramId] = value;
        const result = evaluateCandidateWrite({
            origin,
            liveDevice,
            paramId,
            value,
            forceWriteAllKeys: forceWriteAllKeys === true,
        });
        presentCount += result.present ? 1 : 0;
        anyEffectiveChange ||= result.effectiveChange;
        if (result.action) {
            actions.push(result.action);
        }
    }

    if (!anyEffectiveChange && !isPartialLegacySet(forceWriteAllKeys, presentCount, candidateValues.size)) {
        return { status: 'noop' };
    }
    if (validateBeforeCommit && !validateBeforeCommit(mergedValues)) {
        return { status: 'invalid' };
    }
    return { status: 'ready', actions };
}

function applyCommittedPatchToStore(input: {
    origin: ParamOrigin;
    actions: readonly SetDeviceParameterAction[];
    chainOrder?: ProofPatch['chainOrder'];
}): void {
    const { origin, actions, chainOrder } = input;
    const { deviceId, trackId } = origin;
    const liveOwner = proofParamOrigin.findOwner(trackId, deviceId);
    const committedValues: Record<string, number> = Object.assign({}, liveOwner?.device.parameterValues);
    const committedKeys = new Set<string>();
    for (const action of actions) {
        const { paramId, value } = action.payload;
        if (!proofPatchProjection.isPreviewHeld(deviceId, paramId)) {
            committedValues[paramId] = value;
            committedKeys.add(paramId);
        }
    }
    const currentPatch = getProofState(deviceId).patch;
    const committedDelta = decodeProofPatchKeys({ values: committedValues, keys: committedKeys, currentPatch });
    if (chainOrder && !chainOrder.every((value, index) => currentPatch.chainOrder[index] === value)) {
        committedDelta.chainOrder = [...chainOrder];
    }
    if (Object.keys(committedDelta).length > 0 || currentPatch.presetId !== undefined) {
        updateProofPatch({ deviceId, patch: committedDelta });
    }
    if (chainOrder && !proofPatchProjection.hasSyncedChainOrder(deviceId, chainOrder)) {
        sendProofChainOrder(deviceId, chainOrder);
    }
}

async function dispatchCommitActions(input: {
    actions: readonly SetDeviceParameterAction[];
    label: string;
    shouldExecute: () => boolean;
    shouldCommit: () => boolean;
    runtimeAuthorityFor: (
        paramId: string
    ) => { trackId: string; deviceId: string; paramId: string; owner: symbol; isCurrent: () => boolean } | undefined;
    onCommitted: () => void;
}): Promise<void> {
    const { actions, label, shouldExecute, shouldCommit, runtimeAuthorityFor, onCommitted } = input;
    const firstAction = actions[0];
    if (actions.length === 1 && firstAction) {
        await executeUserAppAction(firstAction, {
            shouldExecute,
            shouldCommit,
            deviceParameterRuntimeAuthority: runtimeAuthorityFor(firstAction.payload.paramId),
            onCommitted,
        });
        return;
    }
    const { groupId } = generateGroupId(label);
    await executeUserAppActionBatch(actions, {
        groupId,
        groupLabel: label,
        shouldExecute,
        deviceParameterRuntimeAuthority: (action) =>
            action.type === 'setDeviceParameter' ? runtimeAuthorityFor(action.payload.paramId) : undefined,
        onCommitted,
    });
}

function collectSupersededParamIds(takenHeld: ReadonlyMap<string, HeldPreview>): Set<string> {
    const paramIds = new Set<string>();
    for (const [paramId, held] of takenHeld.entries()) {
        if (proofParamOrigin.isSupersededLocally(held) && !held.runtime.canCommit()) {
            paramIds.add(paramId);
        }
    }
    return paramIds;
}

function syncSupersededCommittedAudio(
    deviceId: string,
    supersededParamIds: ReadonlySet<string>,
    actions: readonly SetDeviceParameterAction[]
): void {
    for (const action of actions) {
        const { paramId, value } = action.payload;
        if (supersededParamIds.has(paramId) && !proofPatchProjection.isPreviewHeld(deviceId, paramId)) {
            sendProofParam(deviceId, paramId, value);
        }
    }
}

function syncSupersededLiveAudio(deviceId: string, supersededParamIds: ReadonlySet<string>, liveDevice: Device): void {
    const saved = liveDevice.parameterValues;
    for (const paramId of supersededParamIds) {
        if (proofPatchProjection.isPreviewHeld(deviceId, paramId)) {
            continue;
        }
        let value: number | undefined = proofParamOrigin.readAbsentValue(liveDevice, paramId);
        if (Object.hasOwn(saved, paramId)) {
            value = saved[paramId];
        }
        if (value !== undefined) {
            sendProofParam(deviceId, paramId, value);
        }
    }
}

async function executeCommitPlan(input: {
    origin: ParamOrigin;
    actions: readonly SetDeviceParameterAction[];
    takenHeld: ReadonlyMap<string, HeldPreview>;
    label: string;
    validateBeforeCommit?: (parameterValues: Readonly<Record<string, number>>) => boolean;
    chainOrder?: ProofPatch['chainOrder'];
    onCommitted?: () => void;
}): Promise<void> {
    const { origin, actions, takenHeld, label, validateBeforeCommit, chainOrder, onCommitted } = input;
    const { deviceId, trackId } = origin;
    const receipt = { committed: false };
    function allHeldValid(): boolean {
        return Array.from(takenHeld.values()).every(
            (held) => proofParamOrigin.isSupersededLocally(held) || held.runtime.canCommit()
        );
    }
    function shouldExecute(): boolean {
        const liveDevice = proofParamOrigin.matchesCurrent(origin);
        if (!liveDevice || !allHeldValid()) {
            return false;
        }
        if (!validateBeforeCommit) {
            return true;
        }
        const merged: Record<string, number> = Object.assign({}, liveDevice.parameterValues);
        for (const action of actions) {
            merged[action.payload.paramId] = action.payload.value;
        }
        return validateBeforeCommit(merged);
    }
    function runtimeAuthorityFor(paramId: string) {
        const held = takenHeld.get(paramId);
        if (!held) {
            return undefined;
        }
        return {
            trackId,
            deviceId,
            paramId,
            owner: held.runtime.owner,
            isCurrent: () => proofParamOrigin.matchesCurrent(origin) !== undefined && held.runtime.canCommit(),
        };
    }
    try {
        await dispatchCommitActions({
            actions,
            label,
            shouldExecute,
            shouldCommit: () => proofParamOrigin.matchesCurrent(origin) !== undefined && allHeldValid(),
            runtimeAuthorityFor,
            onCommitted: () => {
                receipt.committed = true;
                const supersededParamIds = collectSupersededParamIds(takenHeld);
                proofParamOrigin.advanceQueuedBaselines({
                    deviceId,
                    ownTakenHeld: takenHeld,
                    activePreviews: previewsByDevice.get(deviceId),
                    writes: actions.map((action) => action.payload),
                });
                proofParamOrigin.releaseHeld(deviceId, takenHeld.values());
                proofParamOrigin.retireLatestTokens(deviceId, takenHeld.values());
                applyCommittedPatchToStore({ origin, actions, chainOrder });
                syncSupersededCommittedAudio(deviceId, supersededParamIds, actions);
                onCommitted?.();
            },
        });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Proof parameter change failed', 'error');
    } finally {
        if (!receipt.committed) {
            proofParamOrigin.restoreOrReleaseForOrigin(origin, takenHeld);
        }
    }
}

function resolveNonReadyPlan(input: {
    deviceId: string;
    plan: Exclude<CommitPlan, { status: 'ready' }>;
    takenHeld: ReadonlyMap<string, HeldPreview>;
    liveDevice: Device;
    onCommitted?: () => void;
}): void {
    const supersededParamIds = collectSupersededParamIds(input.takenHeld);
    proofParamOrigin.restoreHeld(input.deviceId, input.takenHeld, input.liveDevice);
    proofParamOrigin.retireLatestTokens(input.deviceId, input.takenHeld.values());
    syncSupersededLiveAudio(input.deviceId, supersededParamIds, input.liveDevice);
    if (input.plan.status === 'noop' && input.takenHeld.size > 0) {
        input.onCommitted?.();
    }
}

type CommitTaskInput = CommitProofParamsInput & {
    previous: ParamSettlement | undefined;
    initialPlan: CommitPlan | null;
    origin: ParamOrigin;
    takenHeld: ReadonlyMap<string, HeldPreview>;
    candidateValues: ReadonlyMap<string, number>;
};

async function runQueuedCommitTask(input: CommitTaskInput): Promise<void> {
    let plan = input.initialPlan;
    if (input.previous) {
        await Promise.allSettled([input.previous.done]);
        const currentDevice = proofParamOrigin.matchesCurrent(input.origin);
        if (!currentDevice) {
            proofParamOrigin.restoreOrReleaseForOrigin(input.origin, input.takenHeld);
            return;
        }
        plan = planCommitActions({
            liveDevice: currentDevice,
            origin: input.origin,
            takenHeld: input.takenHeld,
            candidateValues: input.candidateValues,
            validateBeforeCommit: input.validateBeforeCommit,
            forceWriteAllKeys: input.forceWriteAllKeys,
        });
        if (plan.status !== 'ready') {
            resolveNonReadyPlan({
                deviceId: input.deviceId,
                plan,
                takenHeld: input.takenHeld,
                liveDevice: currentDevice,
                onCommitted: input.onCommitted,
            });
            return;
        }
    }
    if (plan?.status === 'ready') {
        await executeCommitPlan({
            origin: input.origin,
            actions: plan.actions,
            takenHeld: input.takenHeld,
            label: input.label,
            validateBeforeCommit: input.validateBeforeCommit,
            chainOrder: input.chainOrder,
            onCommitted: input.onCommitted,
        });
    }
}

function commit(input: CommitProofParamsInput): Promise<void> {
    const { deviceId, groupKey, writes, validateBeforeCommit, forceWriteAllKeys, onCommitted } = input;
    const takenHeld = takeHeldGroup(deviceId, groupKey);
    const captured = proofParamOrigin.capture(deviceId);
    if (!captured) {
        proofParamOrigin.restoreHeld(deviceId, takenHeld, undefined);
        proofParamOrigin.retireLatestTokens(deviceId, takenHeld.values());
        return Promise.resolve();
    }
    proofPatchProjection.ensure(deviceId);

    const candidateValues = new Map<string, number>();
    for (const held of takenHeld.values()) {
        candidateValues.set(held.paramId, held.previewValue);
    }
    for (const { paramId, value } of writes) {
        candidateValues.set(paramId, value);
    }

    const previous = pendingByDevice.get(deviceId);
    let initialPlan: CommitPlan | null = null;
    if (!previous) {
        initialPlan = planCommitActions({
            liveDevice: captured.device,
            origin: captured.origin,
            takenHeld,
            candidateValues,
            validateBeforeCommit,
            forceWriteAllKeys,
        });
        if (initialPlan.status !== 'ready') {
            resolveNonReadyPlan({ deviceId, plan: initialPlan, takenHeld, liveDevice: captured.device, onCommitted });
            return Promise.resolve();
        }
    }

    const settlement: ParamSettlement = {
        done: Promise.resolve(),
        ownerIsCurrent: () => proofParamOrigin.matchesCurrent(captured.origin) !== undefined,
    };
    proofParamOrigin.registerQueuedHeld(deviceId, takenHeld);
    const task = runQueuedCommitTask({
        ...input,
        previous,
        initialPlan,
        origin: captured.origin,
        takenHeld,
        candidateValues,
    }).finally(() => {
        proofParamOrigin.unregisterQueuedHeld(deviceId, takenHeld);
        if (pendingByDevice.get(deviceId) === settlement) {
            pendingByDevice.delete(deviceId);
        }
    });
    settlement.done = task;
    pendingByDevice.set(deviceId, settlement);
    return task;
}

function cancelHeld(deviceId: string): void {
    const devicePreviews = previewsByDevice.get(deviceId);
    if (!devicePreviews || devicePreviews.size === 0) {
        return;
    }
    previewsByDevice.delete(deviceId);
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    const owner = target.status === 'eligible' ? proofParamOrigin.findOwner(target.trackId, deviceId) : undefined;
    proofParamOrigin.restoreHeld(deviceId, devicePreviews, owner?.device);
    proofParamOrigin.retireLatestTokens(deviceId, devicePreviews.values());
}

function discardHeld(deviceId: string): void {
    const devicePreviews = previewsByDevice.get(deviceId);
    if (!devicePreviews || devicePreviews.size === 0) {
        return;
    }
    previewsByDevice.delete(deviceId);
    proofParamOrigin.releaseHeld(deviceId, devicePreviews.values());
    proofParamOrigin.retireLatestTokens(deviceId, devicePreviews.values());
}

function reset(): void {
    for (const [deviceId, devicePreviews] of previewsByDevice.entries()) {
        proofParamOrigin.releaseHeld(deviceId, devicePreviews.values());
    }
    previewsByDevice.clear();
    proofParamOrigin.resetTracking();
    pendingByDevice.clear();
}

export const proofParamCommit = {
    preview,
    commit,
    cancelHeld,
    discardHeld,
    heldRuntimeOwner: (deviceId: string, paramId: string): symbol | undefined =>
        previewsByDevice.get(deviceId)?.get(paramId)?.runtime.owner,
    settlement: (deviceId: string) => pendingByDevice.get(deviceId),
    reset,
};
