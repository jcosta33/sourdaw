import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { removeSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import {
    type AppAction,
    type DeviceOwnerIncarnation,
    type HandlerAfterCommit,
    type HandlerCommitValidation,
    type HandlerExecutionResult,
    type HandlerValidationContext,
} from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';
import { valuesEqual } from '#/utils/structuralEquality';

import { tracksDevicePatchOwner } from '../../models/DevicePatchOwnerTrackingByDeviceType';
import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { captureDeviceHistoryCommitValidation } from '../../useCases/device/captureDeviceHistoryCommitValidation';
import { captureDeviceSidechainHistory } from '../../useCases/device/captureDeviceSidechainHistory';
import { getDevicePatchOwnerIncarnation } from '../../useCases/device/getDevicePatchOwnerIncarnation';
import { getDeviceSidechainRoutes } from '../../useCases/device/getDeviceSidechainRoutes';
import { prepareRemoveDevice } from '../../useCases/device/prepareRemoveDevice';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { captureClipReplayPublication } from '../clip/captureClipReplayPublication';
import { recordDiscardedDevicePluginStates } from '../track/discardedPluginStateCarry';

import { chainWithoutDeviceIdOnce, isDeviceIdList } from './deviceSessionChainGuard';
import { findPlannedDeviceOwner } from './findPlannedDeviceOwner';

type RemoveDeviceAction = Extract<AppAction, { type: 'removeDevice' }>;
type RestoreDeviceAction = Extract<AppAction, { type: 'restoreDevice' }>;
type SidechainRemovalPlan = {
    status: 'ready';
    commitValidation: HandlerCommitValidation | undefined;
    afterCommit: HandlerAfterCommit[];
    afterAmbiguousCommit: HandlerAfterCommit[];
    runtimeAuthority: ReturnType<typeof captureTrackRemovalRuntimeAuthority>;
};
type SidechainRemovalPreparation = SidechainRemovalPlan | { status: 'conflict'; reason?: string };
type RemovalCapture = {
    trackId: string;
    owner: DeviceOwnerIncarnation;
    recordedRedo?: NonNullable<HandlerValidationContext['recordedRedo']>;
};
type PendingSidechainCapture =
    | {
          inverse: RestoreDeviceAction;
          guard: ReturnType<typeof captureDeviceSidechainHistory>;
          recordedRedo?: NonNullable<HandlerValidationContext['recordedRedo']>;
      }
    | { inverse: null; guard: null; recordedRedo: NonNullable<HandlerValidationContext['recordedRedo']> };
const pendingRemovals = new WeakMap<RemoveDeviceAction, RemovalCapture>();
const pendingSidechainInverses = new WeakMap<RemoveDeviceAction, PendingSidechainCapture>();

function commitValidationForRemoval(action: RemoveDeviceAction, context?: HandlerValidationContext) {
    const capture = pendingRemovals.get(action);
    pendingRemovals.delete(action);
    if (!capture || context?.executionMode === 'isolated-preview') {
        return undefined;
    }
    if (capture.recordedRedo && !capture.recordedRedo.isCurrent()) {
        return null;
    }
    return captureDeviceHistoryCommitValidation({
        kind: 'remove',
        target: { trackId: capture.trackId, deviceId: action.payload.deviceId },
        removed: capture.owner,
    });
}

/** A redo replays this removal with the first run's device snapshot. */
function recordRemovedPluginState(deviceId: string, undoEntryId: string | undefined): void {
    if (undoEntryId === undefined) {
        return;
    }
    const devices = (getTrackStoreState()?.tracks ?? []).flatMap((track) => track.devices);
    recordDiscardedDevicePluginStates(
        undoEntryId,
        devices.filter((device) => device.id === deviceId)
    );
}

function liveOwnerFreezeMatches(deviceId: string, expectedFrozen: boolean | undefined): boolean {
    if (expectedFrozen === undefined) {
        return true;
    }
    const owners = (getTrackStoreState()?.tracks ?? []).filter((track) =>
        track.devices.some((device) => device.id === deviceId)
    );
    const owner = owners.length === 1 ? owners[0] : undefined;
    return owner !== undefined && owner.frozen === expectedFrozen;
}

function plannedOwnerFreezeMatches(
    deviceId: string,
    expectedFrozen: boolean | undefined,
    context: HandlerValidationContext
): boolean {
    if (expectedFrozen === undefined) {
        return true;
    }
    const owner = findPlannedDeviceOwner(deviceId, context);
    return owner !== undefined && owner.frozen === expectedFrozen;
}

function findRemovalTarget(deviceId: string) {
    const state = getTrackStoreState();
    const owners = (state?.tracks ?? []).flatMap((track) => {
        const deviceIndex = track.devices.findIndex((device) => device.id === deviceId);
        if (deviceIndex < 0) {
            return [];
        }
        return [{ track, deviceIndex, device: track.devices[deviceIndex]! }];
    });
    return owners.length === 1 ? owners[0] : undefined;
}

type RemovalTarget = NonNullable<ReturnType<typeof findRemovalTarget>>;

function readInitialRemovalOwner(
    target: RemovalTarget,
    recordedRedo: HandlerValidationContext['recordedRedo'],
    context?: HandlerValidationContext
) {
    if (
        recordedRedo ||
        context?.executionMode === 'isolated-preview' ||
        (!tracksDevicePatchOwner(target.device.type) && getSidechainTargetCapability(target.device.type) === null)
    ) {
        return null;
    }
    if (tracksDevicePatchOwner(target.device.type) && (context?.actions.length ?? 1) !== 1) {
        return null;
    }
    return getDevicePatchOwnerIncarnation({ trackId: target.track.id, deviceId: target.device.id });
}

function applyPriorRemovalOffsets(plannedIndex: number, earlierIndices: readonly number[]): number {
    let adjustedIndex = plannedIndex;
    for (const earlierIndex of earlierIndices.toSorted((left, right) => left - right)) {
        if (earlierIndex <= adjustedIndex) {
            adjustedIndex += 1;
        }
    }
    return adjustedIndex;
}

function earlierAdjustedRemovalIndices(trackId: string, context: HandlerValidationContext): number[] {
    const earlierIndices: number[] = [];
    for (let index = 0; index < context.actionIndex; index++) {
        const priorAction = context.actions[index];
        if (priorAction?.type !== 'removeDevice') {
            continue;
        }
        const priorOwner = findPlannedDeviceOwner(priorAction.payload.deviceId, { ...context, actionIndex: index });
        if (priorOwner?.id !== trackId) {
            continue;
        }
        const priorPlannedIndex = priorOwner.devices.findIndex((device) => device.id === priorAction.payload.deviceId);
        if (priorPlannedIndex >= 0) {
            earlierIndices.push(applyPriorRemovalOffsets(priorPlannedIndex, earlierIndices));
        }
    }
    return earlierIndices;
}

function resolveRestoreOwner(target: RemovalTarget, deviceId: string, context?: HandlerValidationContext) {
    let ownerTrack = target.track;
    let plannedIndex = target.deviceIndex;
    let plannedDevice = target.device;
    if (context) {
        const plannedOwner = findPlannedDeviceOwner(deviceId, context);
        if (plannedOwner) {
            ownerTrack = plannedOwner;
            const index = plannedOwner.devices.findIndex((device) => device.id === deviceId);
            if (index >= 0) {
                plannedIndex = index;
                plannedDevice = plannedOwner.devices[index] ?? target.device;
            }
        }
    }
    let deviceIndex = plannedIndex;
    if (context) {
        deviceIndex = applyPriorRemovalOffsets(plannedIndex, earlierAdjustedRemovalIndices(ownerTrack.id, context));
    }
    return { ownerTrack, plannedDevice, deviceIndex };
}

function describeRestoreDevice(
    target: RemovalTarget,
    deviceId: string,
    removedOwner: DeviceOwnerIncarnation | null,
    context?: HandlerValidationContext
): RestoreDeviceAction {
    const { ownerTrack, plannedDevice, deviceIndex } = resolveRestoreOwner(target, deviceId, context);
    const payload: RestoreDeviceAction['payload'] = {
        trackId: ownerTrack.id,
        deviceSnapshot: structuredClone(plannedDevice),
        deviceIndex,
    };
    if (removedOwner) {
        payload.removedOwner = removedOwner;
    }
    if (typeof ownerTrack.frozen === 'boolean') {
        payload.expectedFrozen = ownerTrack.frozen;
    }
    payload.expectedDeviceIds = ownerTrack.devices
        .filter((device) => device.id !== deviceId)
        .map((device) => device.id);
    return { type: 'restoreDevice', payload };
}

function describeRemoveDeviceRedoAction(
    deviceId: string,
    target: RemovalTarget,
    context?: HandlerValidationContext
): RemoveDeviceAction {
    let redoOwner = target.track;
    if (context) {
        const plannedOwner = findPlannedDeviceOwner(deviceId, context);
        if (plannedOwner) {
            redoOwner = plannedOwner;
        }
    }
    const payload: RemoveDeviceAction['payload'] = {
        deviceId,
        expectedTrackId: redoOwner.id,
        expectedDeviceIds: redoOwner.devices.map((device) => device.id),
    };
    if (typeof redoOwner.frozen === 'boolean') {
        payload.expectedFrozen = redoOwner.frozen;
    }
    return { type: 'removeDevice', payload };
}

function removeRedoIdentityMatches(
    redo: RemoveDeviceAction['payload'],
    action: RemoveDeviceAction,
    inverse: RestoreDeviceAction['payload']
): boolean {
    return (
        redo.deviceId === action.payload.deviceId &&
        redo.expectedTrackId === inverse.trackId &&
        (action.payload.expectedTrackId === undefined || action.payload.expectedTrackId === inverse.trackId)
    );
}

function removeRedoFrozenMatches(
    redo: RemoveDeviceAction['payload'],
    action: RemoveDeviceAction,
    inverse: RestoreDeviceAction['payload']
): boolean {
    return (
        typeof redo.expectedFrozen === 'boolean' &&
        redo.expectedFrozen === inverse.expectedFrozen &&
        (action.payload.expectedFrozen === undefined || action.payload.expectedFrozen === redo.expectedFrozen)
    );
}

function removeRedoChainMatches(
    redo: RemoveDeviceAction['payload'],
    action: RemoveDeviceAction,
    inverse: RestoreDeviceAction['payload']
): boolean {
    const redoDeviceIds = redo.expectedDeviceIds;
    if (!isDeviceIdList(redoDeviceIds)) {
        return false;
    }
    const forwardExpectedDeviceIds = action.payload.expectedDeviceIds;
    if (
        forwardExpectedDeviceIds !== undefined &&
        (!isDeviceIdList(forwardExpectedDeviceIds) || !valuesEqual(forwardExpectedDeviceIds, redoDeviceIds))
    ) {
        return false;
    }
    const expectedInverseDeviceIds = chainWithoutDeviceIdOnce(redoDeviceIds, action.payload.deviceId);
    return expectedInverseDeviceIds !== null && valuesEqual(inverse.expectedDeviceIds, expectedInverseDeviceIds);
}

function isValidRemoveRedoAction(
    redoAction: AppAction | undefined,
    action: RemoveDeviceAction,
    inverseAction: RestoreDeviceAction
): boolean {
    if (redoAction === undefined || redoAction.type !== 'removeDevice') {
        return false;
    }
    const redo = redoAction.payload;
    const inverse = inverseAction.payload;
    return (
        removeRedoIdentityMatches(redo, action, inverse) &&
        removeRedoFrozenMatches(redo, action, inverse) &&
        removeRedoChainMatches(redo, action, inverse)
    );
}

function isValidRestoreInverseAction(
    inverseAction: AppAction | null | undefined,
    action: RemoveDeviceAction
): inverseAction is RestoreDeviceAction {
    if (inverseAction?.type !== 'restoreDevice') {
        return false;
    }
    const { payload } = inverseAction;
    return (
        payload.deviceSnapshot.id === action.payload.deviceId &&
        tracksDevicePatchOwner(payload.deviceSnapshot.type) &&
        isDeviceIdList(payload.expectedDeviceIds) &&
        typeof payload.expectedFrozen === 'boolean' &&
        payload.removedOwner !== undefined &&
        payload.removedOwner.trackObjectId.length > 0 &&
        payload.removedOwner.deviceObjectId.length > 0 &&
        (action.payload.expectedTrackId === undefined || action.payload.expectedTrackId === payload.trackId)
    );
}

function plannedRemovalChainMatches(
    action: RemoveDeviceAction,
    trackId: string,
    expectedDeviceIds: readonly string[],
    context: HandlerValidationContext
): boolean {
    const foreignOwnerExists = (getTrackStoreState()?.tracks ?? []).some(
        (track) => track.id !== trackId && track.devices.some((device) => device.id === action.payload.deviceId)
    );
    const owner = getPlannedTrackState(context, trackId);
    if (foreignOwnerExists || !owner) {
        return false;
    }
    if (!owner.devices.some((device) => device.id === action.payload.deviceId)) {
        return false;
    }
    const currentDeviceIds = owner.devices.map((device) => device.id);
    return (
        expectedDeviceIds.length === currentDeviceIds.length &&
        expectedDeviceIds.every((deviceId, index) => currentDeviceIds[index] === deviceId)
    );
}

function validateDeviceRemoval(action: RemoveDeviceAction, context: HandlerValidationContext): boolean {
    if (!plannedOwnerFreezeMatches(action.payload.deviceId, action.payload.expectedFrozen, context)) {
        return false;
    }
    const { expectedTrackId, expectedDeviceIds } = action.payload;
    if (!expectedTrackId && !expectedDeviceIds) {
        return true;
    }
    if (!expectedTrackId || !expectedDeviceIds) {
        return false;
    }
    return plannedRemovalChainMatches(action, expectedTrackId, expectedDeviceIds, context);
}

function liveRemovalOwnerMatches(action: RemoveDeviceAction): boolean {
    if (!liveOwnerFreezeMatches(action.payload.deviceId, action.payload.expectedFrozen)) {
        return false;
    }
    const { expectedTrackId, expectedDeviceIds } = action.payload;
    if (!expectedTrackId && !expectedDeviceIds) {
        return true;
    }
    if (!expectedTrackId || !expectedDeviceIds) {
        return false;
    }
    const target = findRemovalTarget(action.payload.deviceId);
    if (!target || target.track.id !== expectedTrackId) {
        return false;
    }
    const currentDeviceIds = target.track.devices.map((device) => device.id);
    return (
        expectedDeviceIds.length === currentDeviceIds.length &&
        expectedDeviceIds.every((deviceId, index) => currentDeviceIds[index] === deviceId)
    );
}

function recordedSidechainTargetMatches(
    target: RemovalTarget | undefined,
    recorded: HandlerValidationContext['recordedRedo']
): boolean {
    const inverse = recorded?.inverseAction;
    if (inverse?.type !== 'restoreDevice' || inverse.payload.sidechainRouteSnapshots === undefined) {
        return true;
    }
    if (!recorded?.isCurrent()) {
        return false;
    }
    return target !== undefined && getSidechainTargetCapability(target.device.type) !== null;
}

function recordedSidechainOwnerMatches(
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined
): boolean {
    let expectedOwner = pending?.inverse?.payload.removedOwner;
    const inverse = pending?.recordedRedo?.inverseAction;
    if (inverse?.type === 'restoreDevice') {
        expectedOwner = inverse.payload.removedOwner;
    }
    if (context?.executionMode === 'isolated-preview' || !expectedOwner) {
        return true;
    }
    return valuesEqual(
        getDevicePatchOwnerIncarnation({ trackId: target.track.id, deviceId: target.device.id }),
        expectedOwner
    );
}

function recordedSidechainRoutesMatch(
    routes: ReturnType<typeof getDeviceSidechainRoutes>,
    recorded: HandlerValidationContext['recordedRedo']
): boolean {
    if (!recorded) {
        return true;
    }
    if (!recorded.isCurrent()) {
        return false;
    }
    const inverse = recorded.inverseAction;
    if (inverse?.type !== 'restoreDevice' || inverse.payload.sidechainRouteSnapshots === undefined) {
        return true;
    }
    const expectedRoutes = [...inverse.payload.sidechainRouteSnapshots].sort((left, right) =>
        left.id.localeCompare(right.id)
    );
    return valuesEqual(routes, expectedRoutes);
}

function stageSidechainRemovalEffects(
    routes: ReturnType<typeof getDeviceSidechainRoutes>,
    commitValidation: HandlerCommitValidation | undefined
): SidechainRemovalPreparation {
    const runtimeAuthority = captureTrackRemovalRuntimeAuthority();
    const afterCommit: HandlerAfterCommit[] = [];
    const afterAmbiguousCommit: HandlerAfterCommit[] = [];
    for (const route of routes) {
        const removal = removeSidechainRouteSnapshot(route);
        if (removal.status !== 'written') {
            return { status: 'conflict' };
        }
        if (removal.afterCommit) {
            afterCommit.push(removal.afterCommit);
            afterAmbiguousCommit.push(removal.afterAmbiguousCommit);
        }
    }
    return { status: 'ready', commitValidation, afterCommit, afterAmbiguousCommit, runtimeAuthority };
}

function prepareSidechainRemoval(
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined,
    action: RemoveDeviceAction
): SidechainRemovalPreparation {
    const routes = getDeviceSidechainRoutes(target.device.id);
    if (routes.some((route) => route.targetTrackId !== target.track.id)) {
        return { status: 'conflict' };
    }
    if (!recordedSidechainOwnerMatches(target, pending, context)) {
        return { status: 'conflict', reason: 'The recorded sidechain device owner changed.' };
    }
    if (!recordedSidechainRoutesMatch(routes, pending?.recordedRedo)) {
        return { status: 'conflict', reason: 'The recorded device sidechain routes changed.' };
    }

    const commitValidation = captureRemovalSidechainValidation(target, pending, context);
    if (commitValidation === null) {
        return { status: 'conflict' };
    }
    if (pending?.inverse) {
        pending.inverse.payload.sidechainRouteSnapshots = routes;
    }
    stageReplacementRedo(action, target, pending, context);
    return stageSidechainRemovalEffects(routes, commitValidation);
}

function retiresLaterReplacement(action: AppAction, target: RemovalTarget): boolean {
    if (action.type === 'removeDevice') {
        return action.payload.deviceId === target.device.id;
    }
    if (action.type === 'restoreDevice') {
        return action.payload.deviceSnapshot.id === target.device.id;
    }
    if (action.type === 'removeTrack') {
        return action.payload.trackId === target.track.id;
    }
    return false;
}

function hasLaterReplacementAdd(target: RemovalTarget, context: HandlerValidationContext | undefined): boolean {
    if (!context) {
        return false;
    }
    let replacement = false;
    for (const action of context.actions.slice(context.actionIndex + 1)) {
        if (action.type === 'addDevice' && action.payload.deviceId === target.device.id) {
            replacement = action.payload.trackId === target.track.id;
            continue;
        }
        if (retiresLaterReplacement(action, target)) {
            replacement = false;
        }
    }
    return replacement;
}

function replacementOwnerRecorder(
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined
) {
    const inverse = pending?.inverse;
    if (!inverse || !hasLaterReplacementAdd(target, context)) {
        return undefined;
    }
    return (owner: DeviceOwnerIncarnation): void => {
        inverse.payload.replacementOwner = owner;
    };
}

function stageReplacementRedo(
    action: RemoveDeviceAction,
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined
): void {
    if (context?.replaysRecordedHistory !== true) {
        return;
    }
    if (context.executionMode === 'isolated-preview') {
        return;
    }
    if (!hasLaterReplacementAdd(target, context)) {
        return;
    }
    if (!pending?.inverse) {
        return;
    }
    const recorded = pending.recordedRedo;
    if (!recorded || !recorded.isCurrent()) {
        return;
    }
    const previous = recorded.inverseAction;
    if (previous?.type !== 'restoreDevice') {
        return;
    }
    if (previous.payload.removedOwner) {
        pending.inverse.payload.removedOwner = structuredClone(previous.payload.removedOwner);
    }
    commitRedoInverseCapture({
        phase: 'stage',
        action,
        inverseAction: pending.inverse,
        publicationAuthority: {
            captureIdentity: captureProjectIdentity,
            captureWitness: captureDurableDocumentWitness,
            captureOwnedPublication: captureClipReplayPublication,
        },
    });
}

function captureRemovalSidechainValidation(
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined
) {
    if (context?.executionMode === 'isolated-preview') {
        return undefined;
    }
    let guard = pending?.guard;
    if (!guard) {
        guard = captureDeviceSidechainHistory({ trackId: target.track.id, deviceId: target.device.id });
    }
    return guard(undefined, replacementOwnerRecorder(target, pending, context));
}

function completeRemovalResult(
    result: ReturnType<typeof prepareRemoveDevice>,
    commitValidation: HandlerCommitValidation | undefined,
    sidechain?: SidechainRemovalPlan
): HandlerExecutionResult {
    if (result === 'conflict') {
        return { status: 'conflict' };
    }
    if (result === 'missing') {
        return { status: 'no-write' };
    }
    if (result === 'written') {
        return { status: 'written', commitValidation };
    }
    if (!sidechain) {
        return {
            status: result.outcome,
            commitValidation,
            afterCommit: result.afterCommit,
            afterAmbiguousCommit: result.afterAmbiguousCommit,
        };
    }
    return {
        status: result.outcome,
        commitValidation,
        afterCommit: () =>
            runAllAsyncEffects([...sidechain.afterCommit, result.afterCommit].map(sidechain.runtimeAuthority.guard)),
        afterAmbiguousCommit: () =>
            runAllAsyncEffects(
                [...sidechain.afterAmbiguousCommit, result.afterAmbiguousCommit].map(sidechain.runtimeAuthority.guard)
            ),
    };
}

function executeDeviceRemoval(action: RemoveDeviceAction, context?: HandlerValidationContext): HandlerExecutionResult {
    const pending = pendingSidechainInverses.get(action);
    pendingSidechainInverses.delete(action);
    if (!liveRemovalOwnerMatches(action)) {
        return { status: 'conflict' };
    }
    const target = findRemovalTarget(action.payload.deviceId);
    if (!recordedSidechainTargetMatches(target, pending?.recordedRedo)) {
        return { status: 'conflict', reason: 'The recorded sidechain removal target changed.' };
    }
    const commitValidation = commitValidationForRemoval(action, context);
    if (commitValidation === null) {
        return { status: 'conflict', reason: 'The recorded Grinder removal owner changed.' };
    }
    if (!target || getSidechainTargetCapability(target.device.type) === null) {
        recordRemovedPluginState(action.payload.deviceId, context?.undoEntryId);
        return completeRemovalResult(prepareRemoveDevice(action.payload.deviceId, context), commitValidation);
    }
    const sidechain = prepareSidechainRemoval(target, pending, context, action);
    if (sidechain.status === 'conflict') {
        return sidechain;
    }
    recordRemovedPluginState(action.payload.deviceId, context?.undoEntryId);
    return completeRemovalResult(
        prepareRemoveDevice(action.payload.deviceId, context),
        sidechain.commitValidation,
        sidechain
    );
}

function rememberStockRedo(action: RemoveDeviceAction, recorded: HandlerValidationContext['recordedRedo']) {
    if (!recorded) {
        return undefined;
    }
    const inverse = recorded.inverseAction;
    if (inverse?.type !== 'restoreDevice' || inverse.payload.sidechainRouteSnapshots === undefined) {
        return undefined;
    }
    pendingSidechainInverses.set(action, { inverse: null, guard: null, recordedRedo: recorded });
    return recorded;
}

function rememberGrinderRedo(action: RemoveDeviceAction, recorded: HandlerValidationContext['recordedRedo']): void {
    const inverse = recorded?.inverseAction;
    if (!recorded || inverse?.type !== 'restoreDevice' || !inverse.payload.removedOwner) {
        return;
    }
    if (!tracksDevicePatchOwner(inverse.payload.deviceSnapshot.type)) {
        return;
    }
    pendingRemovals.set(action, {
        trackId: inverse.payload.trackId,
        owner: inverse.payload.removedOwner,
        recordedRedo: recorded,
    });
}

function rememberSidechainInverse(
    action: RemoveDeviceAction,
    target: RemovalTarget,
    inverse: RestoreDeviceAction,
    recorded: HandlerValidationContext['recordedRedo']
): void {
    if (getSidechainTargetCapability(target.device.type) === null) {
        return;
    }
    pendingSidechainInverses.set(action, {
        inverse,
        guard: captureDeviceSidechainHistory(
            { trackId: target.track.id, deviceId: action.payload.deviceId },
            recorded?.isCurrent
        ),
        recordedRedo: recorded,
    });
}

function describeDeviceRemoval(action: RemoveDeviceAction, context?: HandlerValidationContext) {
    pendingRemovals.delete(action);
    pendingSidechainInverses.delete(action);
    const recorded = context?.recordedRedo;
    const stockRecorded = rememberStockRedo(action, recorded);
    rememberGrinderRedo(action, recorded);
    const target = findRemovalTarget(action.payload.deviceId);
    if (!target) {
        return { label: 'Remove device', inverseAction: null };
    }
    const removedOwner = readInitialRemovalOwner(target, recorded, context);
    if (removedOwner && tracksDevicePatchOwner(target.device.type)) {
        pendingRemovals.set(action, { trackId: target.track.id, owner: removedOwner });
    }
    const inverseAction = describeRestoreDevice(target, action.payload.deviceId, removedOwner, context);
    rememberSidechainInverse(action, target, inverseAction, stockRecorded);
    return {
        label: `Remove ${target.device.name}`,
        inverseAction,
        redoAction: describeRemoveDeviceRedoAction(action.payload.deviceId, target, context),
    };
}

export const handleRemoveDevice = createHandler<'removeDevice'>({
    canReportConflict: true,
    validateSessionEntry: ({ action, inverseAction, redoAction }) =>
        action.type === 'removeDevice' &&
        isValidRestoreInverseAction(inverseAction, action) &&
        isValidRemoveRedoAction(redoAction, action, inverseAction),
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedTrackId !== undefined && action.payload.expectedDeviceIds !== undefined,
    validate: validateDeviceRemoval,
    execute: executeDeviceRemoval,
    describe: describeDeviceRemoval,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
