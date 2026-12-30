import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { addSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerAfterCommit, type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';
import { valuesEqual } from '#/utils/structuralEquality';

import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { captureDeviceHistoryCommitValidation } from '../../useCases/device/captureDeviceHistoryCommitValidation';
import { captureDeviceSidechainHistory } from '../../useCases/device/captureDeviceSidechainHistory';
import { getDeviceSidechainRoutes } from '../../useCases/device/getDeviceSidechainRoutes';
import { restoreDevice } from '../../useCases/device/restoreDevice';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import {
    forgettingDiscardedPluginStates,
    overlayDiscardedDevicePluginStates,
} from '../track/discardedPluginStateCarry';

type RestoreDeviceAction = Extract<AppAction, { type: 'restoreDevice' }>;

function restoreDeviceGuardMatches(action: RestoreDeviceAction, context?: HandlerValidationContext): boolean {
    let currentTrack = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
    if (context) {
        currentTrack = getPlannedTrackState(context, action.payload.trackId) ?? undefined;
    }
    if (!currentTrack) {
        return false;
    }
    if (action.payload.expectedFrozen !== undefined && currentTrack.frozen !== action.payload.expectedFrozen) {
        return false;
    }
    const currentDeviceIds = currentTrack.devices.map((device) => device.id);
    const siblingDeviceIds = new Set(
        (action.payload.batchRestoreDevices ?? [])
            .filter((candidate) => candidate.trackId === action.payload.trackId)
            .map((candidate) => candidate.deviceId)
    );
    if (!action.payload.expectedDeviceIds) {
        return true;
    }
    const expectedCurrentDeviceIds = action.payload.expectedDeviceIds.filter(
        (deviceId) => !siblingDeviceIds.has(deviceId) || currentDeviceIds.includes(deviceId)
    );
    return (
        currentDeviceIds.length === expectedCurrentDeviceIds.length &&
        expectedCurrentDeviceIds.every((deviceId, index) => currentDeviceIds[index] === deviceId)
    );
}

function captureRestoreValidation(action: RestoreDeviceAction, context?: HandlerValidationContext) {
    const rebind = context?.rebindDeviceHistory;
    const { removedOwner, trackId, deviceSnapshot } = action.payload;
    if (
        !rebind ||
        !removedOwner ||
        action.payload.sidechainRouteSnapshots !== undefined ||
        context.executionMode === 'isolated-preview'
    ) {
        return undefined;
    }
    const target = { trackId, deviceId: deviceSnapshot.id };
    return captureDeviceHistoryCommitValidation({ kind: 'restore', target, removed: removedOwner, rebind });
}

export const handleRestoreDevice = createHandler<'restoreDevice'>({
    canReportConflict: true,
    rebindDeviceOwner: (action, owner) => {
        const { payload } = action;
        if (
            payload.trackId !== owner.trackId ||
            payload.deviceSnapshot.id !== owner.deviceId ||
            !valuesEqual(payload.removedOwner, owner.previous)
        ) {
            return action;
        }
        return { ...action, payload: { ...payload, removedOwner: owner.current } };
    },
    canReapplyAfterDivergence: (action) => action.payload.expectedDeviceIds !== undefined,
    // The removal this undoes recorded the plugin state a save captured after the snapshot was taken.
    materializeCommandArguments: (action, context) => {
        if (context?.undoEntryId === undefined) {
            return;
        }
        const [deviceSnapshot] = overlayDiscardedDevicePluginStates(context.undoEntryId, [
            action.payload.deviceSnapshot,
        ]);
        if (deviceSnapshot) {
            action.payload.deviceSnapshot = deviceSnapshot;
        }
    },
    validate: restoreDeviceGuardMatches,
    execute: (action, context) => {
        const currentTrack = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        const currentDeviceIds = currentTrack?.devices.map((device) => device.id);
        const batchRestoreDevices = action.payload.batchRestoreDevices ?? [];
        if (!restoreDeviceGuardMatches(action)) {
            return { status: 'conflict' };
        }
        let commitValidation = captureRestoreValidation(action, context);
        if (commitValidation === null) {
            return { status: 'conflict', reason: 'The recorded Grinder restoration owner changed.' };
        }
        const routes = action.payload.sidechainRouteSnapshots;
        const runtimeAuthority = captureTrackRemovalRuntimeAuthority();
        if (routes !== undefined) {
            if (
                getSidechainTargetCapability(action.payload.deviceSnapshot.type) === null ||
                getDeviceSidechainRoutes(action.payload.deviceSnapshot.id).length !== 0 ||
                routes.some(
                    (route) =>
                        route.targetTrackId !== action.payload.trackId ||
                        route.targetDeviceId !== action.payload.deviceSnapshot.id
                ) ||
                new Set(routes.map((route) => route.id)).size !== routes.length
            ) {
                return { status: 'conflict' };
            }
            const target = {
                trackId: action.payload.trackId,
                deviceId: action.payload.deviceSnapshot.id,
            };
            const { removedOwner } = action.payload;
            const rebind = context?.rebindDeviceHistory;
            const restoresMissingTrack =
                context?.replaysRecordedHistory === true &&
                context.actions
                    .slice(0, context.actionIndex)
                    .some((prior) => prior.type === 'restoreTrack' && prior.payload.trackId === target.trackId);
            const retiresOccupant =
                context?.replaysRecordedHistory === true &&
                context.actions
                    .slice(0, context.actionIndex)
                    .some(
                        (prior) =>
                            prior.type === 'removeDevice' &&
                            prior.payload.deviceId === target.deviceId &&
                            prior.payload.expectedTrackId === target.trackId
                    );
            const sidechainGuard =
                context?.executionMode === 'isolated-preview' ? undefined : captureDeviceSidechainHistory(target);
            commitValidation = sidechainGuard?.(
                removedOwner && rebind
                    ? { previous: removedOwner, rebind, restoresMissingTrack, retiresOccupant }
                    : undefined
            );
            if (commitValidation === null) {
                return { status: 'conflict' };
            }
        }
        const missingEarlierSiblingCount = batchRestoreDevices.filter(
            (candidate) =>
                candidate.trackId === action.payload.trackId &&
                candidate.deviceId !== action.payload.deviceSnapshot.id &&
                candidate.deviceIndex < action.payload.deviceIndex &&
                !currentDeviceIds?.includes(candidate.deviceId)
        ).length;
        const insertionIndex = action.payload.deviceIndex - missingEarlierSiblingCount;
        const restoreOptions: Parameters<typeof restoreDevice>[1] = { deferRuntimeEffects: true };
        if (context) {
            restoreOptions.batchContext = context;
        }
        const outcome = restoreDevice(
            {
                trackId: action.payload.trackId,
                deviceSnapshot: action.payload.deviceSnapshot,
                deviceIndex: insertionIndex,
            },
            restoreOptions
        );
        if (outcome === 'conflict') {
            return { status: 'conflict' };
        }
        if (routes !== undefined) {
            const sidechainEffects: HandlerAfterCommit[] = [];
            const ambiguousSidechainEffects: HandlerAfterCommit[] = [];
            for (const route of routes) {
                const restoration = addSidechainRouteSnapshot(route);
                if (restoration.status !== 'written') {
                    return { status: 'conflict' };
                }
                if (restoration.afterCommit) {
                    sidechainEffects.push(restoration.afterCommit);
                    ambiguousSidechainEffects.push(restoration.afterAmbiguousCommit);
                }
            }
            const finalizeDevice = forgettingDiscardedPluginStates(context?.undoEntryId, outcome.afterCommit);
            return {
                status: outcome.outcome,
                commitValidation,
                afterCommit: () =>
                    runAllAsyncEffects([finalizeDevice, ...sidechainEffects].map(runtimeAuthority.guard)),
                afterAmbiguousCommit: () =>
                    runAllAsyncEffects(
                        [outcome.afterAmbiguousCommit, ...ambiguousSidechainEffects].map(runtimeAuthority.guard)
                    ),
            };
        }
        return {
            status: outcome.outcome,
            commitValidation,
            afterCommit: forgettingDiscardedPluginStates(context?.undoEntryId, outcome.afterCommit),
            afterAmbiguousCommit: outcome.afterAmbiguousCommit,
        };
    },
    describe: () => ({ label: 'Restore device' }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
