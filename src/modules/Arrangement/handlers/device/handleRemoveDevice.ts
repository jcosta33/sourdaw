import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { removeSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import {
    type AppAction,
    type DeviceOwnerIncarnation,
    type HandlerAfterCommit,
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
import { recordDiscardedDevicePluginStates } from '../track/discardedPluginStateCarry';

import { chainWithoutDeviceIdOnce, isDeviceIdList } from './deviceSessionChainGuard';
import { findPlannedDeviceOwner } from './findPlannedDeviceOwner';

type RemoveDeviceAction = Extract<AppAction, { type: 'removeDevice' }>;
type RestoreDeviceAction = Extract<AppAction, { type: 'restoreDevice' }>;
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

export const handleRemoveDevice = createHandler<'removeDevice'>({
    canReportConflict: true,
    validateSessionEntry: ({ action, inverseAction, redoAction }) =>
        action.type === 'removeDevice' &&
        isValidRestoreInverseAction(inverseAction, action) &&
        isValidRemoveRedoAction(redoAction, action, inverseAction),
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedTrackId !== undefined && action.payload.expectedDeviceIds !== undefined,
    validate: (action, context) => {
        if (!plannedOwnerFreezeMatches(action.payload.deviceId, action.payload.expectedFrozen, context)) {
            return false;
        }
        if (!action.payload.expectedTrackId && !action.payload.expectedDeviceIds) {
            return true;
        }
        if (!action.payload.expectedTrackId || !action.payload.expectedDeviceIds) {
            return false;
        }
        const foreignOwnerExists = (getTrackStoreState()?.tracks ?? []).some(
            (track) =>
                track.id !== action.payload.expectedTrackId &&
                track.devices.some((device) => device.id === action.payload.deviceId)
        );
        const owner = getPlannedTrackState(context, action.payload.expectedTrackId);
        const currentDeviceIds = owner?.devices.map((device) => device.id);
        return (
            !foreignOwnerExists &&
            owner !== null &&
            owner.devices.some((device) => device.id === action.payload.deviceId) &&
            action.payload.expectedDeviceIds.length === currentDeviceIds?.length &&
            action.payload.expectedDeviceIds.every((deviceId, index) => currentDeviceIds[index] === deviceId)
        );
    },
    execute: (alpha, context) => {
        const pendingSidechain = pendingSidechainInverses.get(alpha);
        pendingSidechainInverses.delete(alpha);
        if (!liveOwnerFreezeMatches(alpha.payload.deviceId, alpha.payload.expectedFrozen)) {
            return { status: 'conflict' };
        }
        if (alpha.payload.expectedTrackId || alpha.payload.expectedDeviceIds) {
            const owners = (getTrackStoreState()?.tracks ?? []).filter((track) =>
                track.devices.some((device) => device.id === alpha.payload.deviceId)
            );
            const owner = owners.length === 1 ? owners[0] : undefined;
            const currentDeviceIds = owner?.devices.map((device) => device.id);
            if (
                !owner ||
                owner.id !== alpha.payload.expectedTrackId ||
                !alpha.payload.expectedDeviceIds ||
                alpha.payload.expectedDeviceIds.length !== currentDeviceIds?.length ||
                alpha.payload.expectedDeviceIds.some((deviceId, index) => currentDeviceIds[index] !== deviceId)
            ) {
                return { status: 'conflict' };
            }
        }
        const target = findRemovalTarget(alpha.payload.deviceId);
        const recorded = pendingSidechain?.recordedRedo;
        const recordedInverse = recorded?.inverseAction;
        const capturesSidechain = target && getSidechainTargetCapability(target.device.type) !== null;
        if (
            recordedInverse?.type === 'restoreDevice' &&
            recordedInverse.payload.sidechainRouteSnapshots !== undefined &&
            (!recorded?.isCurrent() || !capturesSidechain)
        ) {
            return { status: 'conflict', reason: 'The recorded sidechain removal target changed.' };
        }
        let commitValidation = commitValidationForRemoval(alpha, context);
        if (commitValidation === null) {
            return { status: 'conflict', reason: 'The recorded Grinder removal owner changed.' };
        }
        const sidechainEffects: HandlerAfterCommit[] = [];
        const ambiguousSidechainEffects: HandlerAfterCommit[] = [];
        const runtimeAuthority = captureTrackRemovalRuntimeAuthority();
        if (capturesSidechain) {
            const routes = getDeviceSidechainRoutes(alpha.payload.deviceId);
            if (routes.some((route) => route.targetTrackId !== target.track.id)) {
                return { status: 'conflict' };
            }
            let expectedRoutes: RestoreDeviceAction['payload']['sidechainRouteSnapshots'];
            if (recordedInverse?.type === 'restoreDevice') {
                expectedRoutes = recordedInverse.payload.sidechainRouteSnapshots;
            }
            const expectedOwner =
                recordedInverse?.type === 'restoreDevice'
                    ? recordedInverse.payload.removedOwner
                    : pendingSidechain?.inverse?.payload.removedOwner;
            if (
                context?.executionMode !== 'isolated-preview' &&
                expectedOwner &&
                !valuesEqual(
                    getDevicePatchOwnerIncarnation({ trackId: target.track.id, deviceId: alpha.payload.deviceId }),
                    expectedOwner
                )
            ) {
                return { status: 'conflict', reason: 'The recorded sidechain device owner changed.' };
            }
            if (
                recorded &&
                (!recorded.isCurrent() ||
                    (expectedRoutes !== undefined &&
                        !valuesEqual(
                            routes,
                            [...expectedRoutes].sort((left, right) => left.id.localeCompare(right.id))
                        )))
            ) {
                return { status: 'conflict', reason: 'The recorded device sidechain routes changed.' };
            }
            const sidechainGuard =
                context?.executionMode === 'isolated-preview'
                    ? undefined
                    : (pendingSidechain?.guard ??
                      captureDeviceSidechainHistory({ trackId: target.track.id, deviceId: alpha.payload.deviceId }));
            commitValidation = sidechainGuard?.();
            if (commitValidation === null) {
                return { status: 'conflict' };
            }
            if (pendingSidechain?.inverse) {
                pendingSidechain.inverse.payload.sidechainRouteSnapshots = routes;
            }
            for (const route of routes) {
                const removal = removeSidechainRouteSnapshot(route);
                if (removal.status !== 'written') {
                    return { status: 'conflict' };
                }
                if (removal.afterCommit) {
                    sidechainEffects.push(removal.afterCommit);
                    ambiguousSidechainEffects.push(removal.afterAmbiguousCommit);
                }
            }
        }
        recordRemovedPluginState(alpha.payload.deviceId, context?.undoEntryId);
        const result = prepareRemoveDevice(alpha.payload.deviceId, context);
        if (result === 'conflict') {
            return { status: 'conflict' };
        }
        if (result === 'missing') {
            return { status: 'no-write' };
        }
        if (result === 'written') {
            return { status: 'written', commitValidation };
        }
        if (capturesSidechain) {
            return {
                status: result.outcome,
                commitValidation,
                afterCommit: () =>
                    runAllAsyncEffects([...sidechainEffects, result.afterCommit].map(runtimeAuthority.guard)),
                afterAmbiguousCommit: () =>
                    runAllAsyncEffects(
                        [...ambiguousSidechainEffects, result.afterAmbiguousCommit].map(runtimeAuthority.guard)
                    ),
            };
        }
        return {
            status: result.outcome,
            commitValidation,
            afterCommit: result.afterCommit,
            afterAmbiguousCommit: result.afterAmbiguousCommit,
        };
    },
    describe: (action, context) => {
        pendingRemovals.delete(action);
        pendingSidechainInverses.delete(action);
        const recordedRedo = context?.recordedRedo;
        const inverse = recordedRedo?.inverseAction;
        const stockRecordedRedo =
            inverse?.type === 'restoreDevice' && inverse.payload.sidechainRouteSnapshots !== undefined
                ? recordedRedo
                : undefined;
        if (stockRecordedRedo) {
            pendingSidechainInverses.set(action, { inverse: null, guard: null, recordedRedo: stockRecordedRedo });
        }
        if (
            recordedRedo &&
            inverse?.type === 'restoreDevice' &&
            inverse.payload.removedOwner &&
            tracksDevicePatchOwner(inverse.payload.deviceSnapshot.type)
        ) {
            pendingRemovals.set(action, {
                trackId: inverse.payload.trackId,
                owner: inverse.payload.removedOwner,
                recordedRedo,
            });
        }
        const target = findRemovalTarget(action.payload.deviceId);
        if (!target) {
            return { label: 'Remove device', inverseAction: null };
        }
        const removedOwner = readInitialRemovalOwner(target, recordedRedo, context);
        if (removedOwner && tracksDevicePatchOwner(target.device.type)) {
            pendingRemovals.set(action, { trackId: target.track.id, owner: removedOwner });
        }
        const inverseAction = describeRestoreDevice(target, action.payload.deviceId, removedOwner, context);
        if (getSidechainTargetCapability(target.device.type) !== null) {
            pendingSidechainInverses.set(action, {
                inverse: inverseAction,
                guard: captureDeviceSidechainHistory(
                    { trackId: target.track.id, deviceId: action.payload.deviceId },
                    stockRecordedRedo?.isCurrent
                ),
                recordedRedo: stockRecordedRedo,
            });
        }
        return {
            label: `Remove ${target.device.name}`,
            inverseAction,
            redoAction: describeRemoveDeviceRedoAction(action.payload.deviceId, target, context),
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
