import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { addSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import {
    type AppAction,
    type HandlerAfterCommit,
    type HandlerCommitValidation,
    type HandlerExecutionResult,
    type HandlerValidationContext,
} from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';
import { valuesEqual } from '#/utils/structuralEquality';

import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { captureDeviceHistoryCommitValidation } from '../../useCases/device/captureDeviceHistoryCommitValidation';
import { captureDeviceSidechainHistory } from '../../useCases/device/captureDeviceSidechainHistory';
import { getDevicePatchOwnerIncarnation } from '../../useCases/device/getDevicePatchOwnerIncarnation';
import { getDeviceSidechainRoutes } from '../../useCases/device/getDeviceSidechainRoutes';
import { restoreDevice } from '../../useCases/device/restoreDevice';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import {
    forgettingDiscardedPluginStates,
    overlayDiscardedDevicePluginStates,
} from '../track/discardedPluginStateCarry';

import { withSidechainSoloReconciliation } from './withSidechainSoloReconciliation';

type RestoreDeviceAction = Extract<AppAction, { type: 'restoreDevice' }>;
type RestoredDevice = Exclude<ReturnType<typeof restoreDevice>, string>;
type SidechainRestoreEffects =
    | { status: 'ready'; afterCommit: HandlerAfterCommit[]; afterAmbiguousCommit: HandlerAfterCommit[] }
    | { status: 'conflict' };
type RestorationCompletionInput = {
    action: RestoreDeviceAction;
    context: HandlerValidationContext | undefined;
    outcome: RestoredDevice;
    commitValidation: HandlerCommitValidation | undefined;
    runtimeAuthority: ReturnType<typeof captureTrackRemovalRuntimeAuthority>;
};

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

function sidechainRestoreArgumentsMatch(
    action: RestoreDeviceAction,
    routes: NonNullable<RestoreDeviceAction['payload']['sidechainRouteSnapshots']>
): boolean {
    if (getSidechainTargetCapability(action.payload.deviceSnapshot.type) === null) {
        return false;
    }
    if (getDeviceSidechainRoutes(action.payload.deviceSnapshot.id).length > 0) {
        return false;
    }
    if (
        routes.some(
            (route) =>
                route.targetTrackId !== action.payload.trackId ||
                route.targetDeviceId !== action.payload.deviceSnapshot.id
        )
    ) {
        return false;
    }
    return new Set(routes.map((route) => route.id)).size === routes.length;
}

function hasPriorTrackRestore(trackId: string, context: HandlerValidationContext | undefined): boolean {
    if (context?.replaysRecordedHistory !== true) {
        return false;
    }
    return context.actions
        .slice(0, context.actionIndex)
        .some((prior) => prior.type === 'restoreTrack' && prior.payload.trackId === trackId);
}

function hasPriorDeviceRetirement(
    target: { trackId: string; deviceId: string },
    context: HandlerValidationContext | undefined
): boolean {
    if (context?.replaysRecordedHistory !== true) {
        return false;
    }
    return context.actions
        .slice(0, context.actionIndex)
        .some(
            (prior) =>
                prior.type === 'removeDevice' &&
                prior.payload.deviceId === target.deviceId &&
                prior.payload.expectedTrackId === target.trackId
        );
}

function captureSidechainRestoreValidation(action: RestoreDeviceAction, context: HandlerValidationContext | undefined) {
    if (context?.executionMode === 'isolated-preview') {
        return undefined;
    }
    const target = { trackId: action.payload.trackId, deviceId: action.payload.deviceSnapshot.id };
    const guard = captureDeviceSidechainHistory(
        target,
        undefined,
        action.payload.sidechainRouteSnapshots,
        context?.replaysRecordedHistory === true
    );
    const { removedOwner } = action.payload;
    const rebind = context?.rebindDeviceHistory;
    if (!removedOwner || !rebind) {
        if (getDevicePatchOwnerIncarnation(target)) {
            return null;
        }
        return guard();
    }
    return guard({
        previous: removedOwner,
        rebind,
        restoresMissingTrack: hasPriorTrackRestore(target.trackId, context),
        retiresOccupant: hasPriorDeviceRetirement(target, context),
        replacementOwner: action.payload.replacementOwner,
    });
}

function restoreDeviceAtEffectiveIndex(action: RestoreDeviceAction, context: HandlerValidationContext | undefined) {
    const currentTrack = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
    const currentDeviceIds = currentTrack?.devices.map((device) => device.id);
    const missingEarlierSiblingCount = (action.payload.batchRestoreDevices ?? []).filter(
        (candidate) =>
            candidate.trackId === action.payload.trackId &&
            candidate.deviceId !== action.payload.deviceSnapshot.id &&
            candidate.deviceIndex < action.payload.deviceIndex &&
            !currentDeviceIds?.includes(candidate.deviceId)
    ).length;
    const restoreOptions: Parameters<typeof restoreDevice>[1] = { deferRuntimeEffects: true };
    if (context) {
        restoreOptions.batchContext = context;
    }
    return restoreDevice(
        {
            trackId: action.payload.trackId,
            deviceSnapshot: action.payload.deviceSnapshot,
            deviceIndex: action.payload.deviceIndex - missingEarlierSiblingCount,
        },
        restoreOptions
    );
}

function stageSidechainRestoreEffects(
    routes: NonNullable<RestoreDeviceAction['payload']['sidechainRouteSnapshots']>
): SidechainRestoreEffects {
    const afterCommit: HandlerAfterCommit[] = [];
    const afterAmbiguousCommit: HandlerAfterCommit[] = [];
    for (const route of routes) {
        const restoration = withSidechainSoloReconciliation(
            addSidechainRouteSnapshot({ ...route, tap: route.tap ?? 'post-fader' })
        );
        if (restoration.status !== 'written') {
            return { status: 'conflict' };
        }
        if (restoration.afterCommit) {
            afterCommit.push(restoration.afterCommit);
        }
        if (restoration.afterAmbiguousCommit) {
            afterAmbiguousCommit.push(restoration.afterAmbiguousCommit);
        }
    }
    return { status: 'ready', afterCommit, afterAmbiguousCommit };
}

function completeRestorationResult({
    action,
    context,
    outcome,
    commitValidation,
    runtimeAuthority,
}: RestorationCompletionInput): HandlerExecutionResult {
    const finalizeDevice = forgettingDiscardedPluginStates(context?.undoEntryId, outcome.afterCommit);
    const routes = action.payload.sidechainRouteSnapshots;
    if (routes === undefined) {
        return {
            status: outcome.outcome,
            commitValidation,
            afterCommit: finalizeDevice,
            afterAmbiguousCommit: outcome.afterAmbiguousCommit,
        };
    }
    const sidechain = stageSidechainRestoreEffects(routes);
    if (sidechain.status === 'conflict') {
        return sidechain;
    }
    return {
        status: outcome.outcome,
        commitValidation,
        afterCommit: () => runAllAsyncEffects([finalizeDevice, ...sidechain.afterCommit].map(runtimeAuthority.guard)),
        afterAmbiguousCommit: () =>
            runAllAsyncEffects(
                [outcome.afterAmbiguousCommit, ...sidechain.afterAmbiguousCommit].map(runtimeAuthority.guard)
            ),
    };
}

function executeDeviceRestoration(
    action: RestoreDeviceAction,
    context?: HandlerValidationContext
): HandlerExecutionResult {
    if (!restoreDeviceGuardMatches(action)) {
        return { status: 'conflict' };
    }
    let commitValidation = captureRestoreValidation(action, context);
    if (commitValidation === null) {
        return { status: 'conflict', reason: 'The recorded Grinder restoration owner changed.' };
    }
    const runtimeAuthority = captureTrackRemovalRuntimeAuthority();
    const routes = action.payload.sidechainRouteSnapshots;
    if (routes !== undefined) {
        if (!sidechainRestoreArgumentsMatch(action, routes)) {
            return { status: 'conflict' };
        }
        commitValidation = captureSidechainRestoreValidation(action, context);
        if (commitValidation === null) {
            return { status: 'conflict' };
        }
    }
    const outcome = restoreDeviceAtEffectiveIndex(action, context);
    if (outcome === 'conflict') {
        return { status: 'conflict' };
    }
    return completeRestorationResult({ action, context, outcome, commitValidation, runtimeAuthority });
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
    execute: executeDeviceRestoration,
    describe: () => ({ label: 'Restore device' }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
