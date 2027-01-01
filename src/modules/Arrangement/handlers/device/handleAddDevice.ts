import { engineParameterAdmissionRegistry, hostsPadOutputs, updateDeviceParam } from '#/modules/AudioEngine/useCases';
import {
    BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION,
    isCorrectedBacteriaLinearCrossoverRevision,
} from '#/utils/bacteriaParameterReplay';
import { createHandler } from '#/utils/createHandler';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';
import { type AppAction, type HandlerSessionActionEntry, type HandlerValidationContext } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';
import { valuesEqual } from '#/utils/structuralEquality';

import { resolveAddedDeviceInternalParameters } from '../../models/AddedDeviceParameterValues';
import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { type Device, type Track } from '../../stores/trackStore';
import { writeDeviceToProject } from '../../useCases/device/addDevice';
import { applyDeviceChainRuntimeDelta } from '../../useCases/device/applyDeviceChainRuntimeDelta';
import { deviceCreationState } from '../../useCases/device/deviceCreationState';
import { findAddedDevicePlugin } from '../../useCases/device/findAddedDevicePlugin';
import {
    getRuntimeDeviceDeltaPostCommitFailure,
    type RuntimeDeviceDeltaPostCommitError,
} from '../../useCases/device/runtimeDeviceDeltaPostCommit';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { projectTrackToLiveStrip } from '../../useCases/projectTrackToLiveStrip';
import {
    getRuntimeTrackStripInitializationPostCommitFailure,
    type RuntimeTrackStripInitializationPostCommitError,
} from '../../useCases/runtimeTrackStripPostCommit';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { hasProjectEntityIdCollision } from '../projectEntityIdCollision';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { chainWithDeviceIdInsertedAtForwardPosition, isDeviceIdList } from './deviceSessionChainGuard';

type AddDeviceAction = Extract<AppAction, { type: 'addDevice' }>;
type DeviceIndexResolution = { status: 'resolved'; deviceIndex?: number } | { status: 'conflict' };
type ExternalPluginActivation = Parameters<
    NonNullable<Parameters<typeof projectTrackToLiveStrip>[0]['onExternalPluginActivation']>
>[0];
type FailedExternalPluginActivation = Extract<Awaited<ExternalPluginActivation>, { status: 'failed' }>;

class RuntimeExternalPluginActivationPostCommitError extends Error {
    public readonly activation: FailedExternalPluginActivation;
    public readonly pendingEffect: Readonly<{
        kind: 'runtime-graph';
        reason: string;
        remediation: 'repair';
        state: 'pending';
    }>;
    public readonly remediation = 'repair' as const;

    constructor(trackId: string, activation: FailedExternalPluginActivation) {
        const reason = `External plugin activation for promoted track ${trackId} failed during ${activation.stage}: ${activation.reason}`;
        super(`${reason}. The project commit succeeded and requires runtime graph repair.`);
        this.name = 'RuntimeExternalPluginActivationPostCommitError';
        this.activation = activation;
        this.pendingEffect = Object.freeze({
            kind: 'runtime-graph',
            reason,
            remediation: 'repair',
            state: 'pending',
        });
    }
}

function ensureDeviceId(action: AddDeviceAction): string {
    if (action.payload.deviceId) {
        return action.payload.deviceId;
    }
    const deviceId = `device-${crypto.randomUUID().slice(0, 8)}`;
    action.payload.deviceId = deviceId;
    return deviceId;
}

// Placeholder chains for bare adds (no pre-declared expecteds), keyed by
// action; execute fills them with the actual post-add chain so the shared
// inverse payload carried into history matches what undo will validate
// against regardless of chain mutations by earlier batch actions or
// afterDeviceId mid-chain insertion.
const pendingBareChains = new WeakMap<object, string[]>();

function finalizeBareChain(action: AddDeviceAction): void {
    const expectedDeviceIds = pendingBareChains.get(action);
    if (!expectedDeviceIds) {
        return;
    }
    pendingBareChains.delete(action);
    const chain =
        getTrackStoreState()
            ?.tracks.find((track) => track.id === action.payload.trackId)
            ?.devices.map((device) => device.id) ?? [];
    expectedDeviceIds.splice(0, expectedDeviceIds.length, ...chain);
}

function resolveDeviceIndex(action: AddDeviceAction, context?: HandlerValidationContext): DeviceIndexResolution {
    if (
        !action.payload.expectedDeviceIds &&
        !action.payload.afterDeviceId &&
        action.payload.expectedFrozen === undefined
    ) {
        return { status: 'resolved' };
    }
    const track = context
        ? getPlannedTrackState(context, action.payload.trackId)
        : getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
    if (!track || (action.payload.expectedFrozen !== undefined && track.frozen !== action.payload.expectedFrozen)) {
        return { status: 'conflict' };
    }
    const currentDeviceIds = track.devices.map((device) => device.id);
    if (
        action.payload.expectedDeviceIds &&
        (action.payload.expectedDeviceIds.length !== currentDeviceIds.length ||
            action.payload.expectedDeviceIds.some((deviceId, index) => currentDeviceIds[index] !== deviceId))
    ) {
        return { status: 'conflict' };
    }
    let deviceIndex = track.devices.length;
    if (action.payload.afterDeviceId) {
        const matchingAnchorIndices = track.devices.flatMap((device, index) =>
            device.id === action.payload.afterDeviceId ? [index] : []
        );
        if (matchingAnchorIndices.length !== 1) {
            return { status: 'conflict' };
        }
        deviceIndex = matchingAnchorIndices[0]! + 1;
    }
    return { status: 'resolved', deviceIndex };
}

function getUniqueCurrentTrack(trackId: string): Track | null {
    const owners = (getTrackStoreState()?.tracks ?? []).filter((track) => track.id === trackId);
    return owners.length === 1 ? owners[0]! : null;
}

function getAuthoritativeCurrentDevice(trackId: string, committedDevice: Device): Device | null {
    const currentTrack = getUniqueCurrentTrack(trackId);
    if (!currentTrack) {
        return null;
    }
    return (
        currentTrack.devices.find(
            (candidate) =>
                candidate.id === committedDevice.id &&
                candidate.type === committedDevice.type &&
                candidate.externalPluginId === committedDevice.externalPluginId &&
                candidate.externalInstanceId === committedDevice.externalInstanceId
        ) ?? null
    );
}

function resolveAddedDeviceType(deviceType: string): string {
    return findAddedDevicePlugin(deviceType)?.id ?? deviceType;
}

function matchesDeviceCreationState(action: AddDeviceAction, context?: HandlerValidationContext): boolean {
    const { deviceType, initialDeviceState, initialBacteriaLinearCrossoverRevision } = action.payload;
    const addedDeviceType = resolveAddedDeviceType(deviceType);
    if (
        initialBacteriaLinearCrossoverRevision !== undefined &&
        (addedDeviceType !== DEVICE_TYPE_IDS.bacteria ||
            !isCorrectedBacteriaLinearCrossoverRevision(initialBacteriaLinearCrossoverRevision))
    ) {
        return false;
    }
    if (context?.replaysRecordedHistory) {
        return initialDeviceState === undefined || addedDeviceType === 'toaster';
    }
    return jsonValuesEqual(initialDeviceState, deviceCreationState.create(addedDeviceType));
}

function resolveDescribeTrack(trackId: string, context: HandlerValidationContext | undefined): Track | undefined {
    if (context) {
        return getPlannedTrackState(context, trackId) ?? undefined;
    }
    return getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
}

function describeAddDeviceRedoAction(
    action: AddDeviceAction,
    deviceId: string,
    track: Track | undefined
): AddDeviceAction | undefined {
    const hasExpectedIds = action.payload.expectedDeviceIds !== undefined;
    const hasExpectedFrozen = action.payload.expectedFrozen !== undefined;
    if (!track && !hasExpectedIds && !hasExpectedFrozen) {
        return undefined;
    }
    const redoPayload: {
        trackId: string;
        deviceType: string;
        afterDeviceId?: string;
        deviceId: string;
        initialDeviceState?: AddDeviceAction['payload']['initialDeviceState'];
        expectedDeviceIds?: readonly string[];
        expectedFrozen?: boolean;
    } = { ...action.payload, deviceId };
    if (action.payload.expectedDeviceIds) {
        redoPayload.expectedDeviceIds = [...action.payload.expectedDeviceIds];
    } else if (track) {
        redoPayload.expectedDeviceIds = track.devices.map((device) => device.id);
    }
    const expectedFrozen = action.payload.expectedFrozen ?? track?.frozen;
    if (typeof expectedFrozen === 'boolean') {
        redoPayload.expectedFrozen = expectedFrozen;
    }
    return { type: 'addDevice', payload: redoPayload };
}

function isAddDeviceInverseConsistent(
    action: AddDeviceAction,
    inverseAction: HandlerSessionActionEntry['inverseAction']
): inverseAction is Extract<AppAction, { type: 'removeDevice' }> {
    if (inverseAction?.type !== 'removeDevice') {
        return false;
    }
    const deviceId = inverseAction.payload.deviceId;
    return (
        typeof deviceId === 'string' &&
        deviceId.length > 0 &&
        (action.payload.deviceId === undefined || action.payload.deviceId === deviceId) &&
        inverseAction.payload.expectedTrackId === action.payload.trackId &&
        typeof inverseAction.payload.expectedFrozen === 'boolean' &&
        (action.payload.expectedFrozen === undefined ||
            action.payload.expectedFrozen === inverseAction.payload.expectedFrozen) &&
        isDeviceIdList(inverseAction.payload.expectedDeviceIds)
    );
}

function addDeviceRedoIdentityMatches(
    action: AddDeviceAction,
    inverse: Extract<AppAction, { type: 'removeDevice' }>['payload'],
    redo: AddDeviceAction['payload']
): boolean {
    return (
        redo.trackId === action.payload.trackId &&
        redo.deviceType === action.payload.deviceType &&
        redo.deviceId === inverse.deviceId &&
        redo.afterDeviceId === action.payload.afterDeviceId
    );
}

function addDeviceRedoFrozenMatches(
    action: AddDeviceAction,
    inverse: Extract<AppAction, { type: 'removeDevice' }>['payload'],
    redo: AddDeviceAction['payload']
): boolean {
    return (
        typeof redo.expectedFrozen === 'boolean' &&
        inverse.expectedFrozen === redo.expectedFrozen &&
        (action.payload.expectedFrozen === undefined || action.payload.expectedFrozen === redo.expectedFrozen)
    );
}

function addDeviceRedoChainMatches(
    action: AddDeviceAction,
    inverse: Extract<AppAction, { type: 'removeDevice' }>['payload'],
    redo: AddDeviceAction['payload']
): boolean {
    const redoDeviceIds = redo.expectedDeviceIds;
    const inverseDeviceIds = inverse.expectedDeviceIds;
    if (!isDeviceIdList(redoDeviceIds) || !isDeviceIdList(inverseDeviceIds)) {
        return false;
    }
    if (redoDeviceIds.includes(inverse.deviceId)) {
        return false;
    }
    const forwardExpectedDeviceIds = action.payload.expectedDeviceIds;
    if (
        forwardExpectedDeviceIds !== undefined &&
        (!isDeviceIdList(forwardExpectedDeviceIds) || !valuesEqual(forwardExpectedDeviceIds, redoDeviceIds))
    ) {
        return false;
    }
    const expectedInverseDeviceIds = chainWithDeviceIdInsertedAtForwardPosition(
        redoDeviceIds,
        action.payload.afterDeviceId,
        inverse.deviceId
    );
    return valuesEqual(inverseDeviceIds, expectedInverseDeviceIds);
}

function isAddDeviceRedoConsistent(
    action: AddDeviceAction,
    inverseAction: Extract<AppAction, { type: 'removeDevice' }>,
    redoAction: HandlerSessionActionEntry['redoAction']
): boolean {
    if (redoAction?.type !== 'addDevice') {
        return false;
    }
    const redo = redoAction.payload;
    const inverse = inverseAction.payload;
    return (
        addDeviceRedoIdentityMatches(action, inverse, redo) &&
        addDeviceRedoFrozenMatches(action, inverse, redo) &&
        addDeviceRedoChainMatches(action, inverse, redo)
    );
}

function isAddDeviceSessionEntry({ action, inverseAction, redoAction }: HandlerSessionActionEntry): boolean {
    if (action.type !== 'addDevice' || !isAddDeviceInverseConsistent(action, inverseAction)) {
        return false;
    }
    return isAddDeviceRedoConsistent(action, inverseAction, redoAction);
}

export const handleAddDevice = createHandler<'addDevice'>({
    canReportConflict: true,
    validateSessionEntry: isAddDeviceSessionEntry,
    materializeCommandArguments: (action, context) => {
        if (context?.undoEntryId !== undefined) {
            return;
        }
        const addedDeviceType = resolveAddedDeviceType(action.payload.deviceType);
        if (
            context?.recordedRedo === undefined &&
            !context?.hasCommandEnvelope &&
            !context?.replaysRecordedAction &&
            addedDeviceType === DEVICE_TYPE_IDS.bacteria &&
            action.payload.initialBacteriaLinearCrossoverRevision === undefined
        ) {
            action.payload.initialBacteriaLinearCrossoverRevision = BACTERIA_CORRECTED_LINEAR_CROSSOVER_REVISION;
        }
        const state = deviceCreationState.create(addedDeviceType);
        if (state === undefined) {
            delete action.payload.initialDeviceState;
        } else {
            action.payload.initialDeviceState = state;
        }
    },
    validate: (action, context) =>
        matchesDeviceCreationState(action, context) &&
        resolveDeviceIndex(action, context).status === 'resolved' &&
        !hasProjectEntityIdCollision(ensureDeviceId(action), context),
    execute: (action, context) => {
        const resolution = resolveDeviceIndex(action);
        if (resolution.status === 'conflict' || !matchesDeviceCreationState(action, context)) {
            return { status: 'conflict' };
        }
        const deviceId = ensureDeviceId(action);
        const beforeTrack = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId);
        const before = beforeTrack ? structuredClone(beforeTrack) : null;
        const addedDevice = writeDeviceToProject(
            action.payload.trackId,
            action.payload.deviceType,
            undefined,
            deviceId,
            resolution.deviceIndex,
            resolveAddedDeviceInternalParameters(
                findAddedDevicePlugin(action.payload.deviceType),
                action.payload.initialBacteriaLinearCrossoverRevision
            ),
            action.payload.initialDeviceState
        );
        if (addedDevice !== null) {
            finalizeBareChain(action);
        }
        if (addedDevice === null) {
            const guarded =
                action.payload.expectedDeviceIds !== undefined ||
                action.payload.expectedFrozen !== undefined ||
                action.payload.afterDeviceId !== undefined;
            return toGuardedHandlerExecutionResult(false, { guarded });
        }
        if (!before) {
            return { status: 'written' };
        }
        const committedDevice = addedDevice;
        const committedBefore = before;
        const insertionIndex = resolution.deviceIndex ?? committedBefore.devices.length;
        const after = {
            ...committedBefore,
            devices: [
                ...committedBefore.devices.slice(0, insertionIndex),
                committedDevice,
                ...committedBefore.devices.slice(insertionIndex),
            ],
        };
        let postCommitFailure:
            | RuntimeDeviceDeltaPostCommitError
            | RuntimeTrackStripInitializationPostCommitError
            | RuntimeExternalPluginActivationPostCommitError
            | AggregateError
            | undefined;
        let parameterInitializationSettled = false;
        async function applyRuntimeEffect(): Promise<void> {
            if (postCommitFailure) {
                throw postCommitFailure;
            }
            const wasLive = shouldCreateLiveTrackStrip(committedBefore, hostsPadOutputs);
            const activatesFolderStrip =
                !wasLive && after.kind === 'folder' && shouldCreateLiveTrackStrip(after, hostsPadOutputs);
            if (!wasLive) {
                if (activatesFolderStrip) {
                    const activationTasks: Array<{
                        activation: ExternalPluginActivation;
                        trackId: string;
                    }> = [];
                    const children = (getTrackStoreState()?.tracks ?? []).filter(
                        (child) => child.parentId === after.id
                    );
                    const promotedChildren = children.filter((child) =>
                        shouldCreateLiveTrackStrip(child, hostsPadOutputs)
                    );
                    const promotedChildIds = promotedChildren.map((child) => child.id);
                    const promotedTrackIds = [after.id, ...promotedChildIds];
                    for (const trackId of promotedTrackIds) {
                        const initializationFailure = getRuntimeTrackStripInitializationPostCommitFailure(
                            projectTrackToLiveStrip({
                                trackId,
                                activateDormantExternalPlugins: true,
                                onExternalPluginActivation: (activation) =>
                                    activationTasks.push({ activation, trackId }),
                            }),
                            trackId
                        );
                        if (initializationFailure) {
                            postCommitFailure = initializationFailure;
                            throw postCommitFailure;
                        }
                    }
                    const activationOutcomes = await Promise.all(
                        activationTasks.map(async ({ activation, trackId }) => ({
                            activation: await activation,
                            trackId,
                        }))
                    );
                    const activationFailures = activationOutcomes.flatMap(({ activation, trackId }) =>
                        activation.status === 'failed'
                            ? [new RuntimeExternalPluginActivationPostCommitError(trackId, activation)]
                            : []
                    );
                    if (activationFailures.length > 0) {
                        const activationFailure =
                            activationFailures.length === 1
                                ? activationFailures[0]!
                                : new AggregateError(
                                      activationFailures,
                                      'Promoted external plugin activations require runtime graph repair'
                                  );
                        postCommitFailure = activationFailure;
                        throw activationFailure;
                    }
                }
                return;
            }
            const result = applyDeviceChainRuntimeDelta({
                before: committedBefore,
                after,
                operation: 'add-device',
                batchContext: context,
            });
            // The host track left project truth after this delta was compiled —
            // a later action in the same commit removed it. Nothing is owed:
            // that action's teardown owns the strip, and the parameter writes
            // below would target a device on a track that no longer exists.
            if (result.acceptance === 'superseded' && result.application === 'not-applied') {
                return;
            }
            if (result.acceptance !== 'superseded') {
                const runtimeFailure = getRuntimeDeviceDeltaPostCommitFailure(result);
                if (runtimeFailure) {
                    postCommitFailure = runtimeFailure;
                    throw postCommitFailure;
                }
            }
            if (parameterInitializationSettled) {
                return;
            }
            const authoritativeDevice = getAuthoritativeCurrentDevice(after.id, committedDevice);
            if (!authoritativeDevice) {
                parameterInitializationSettled = true;
                return;
            }
            for (const [parameterId, value] of orderDeviceParametersForReplay(
                authoritativeDevice.type,
                engineParameterAdmissionRegistry.resolve(authoritativeDevice)
            )) {
                updateDeviceParam(after.id, authoritativeDevice.id, parameterId, value);
            }
            parameterInitializationSettled = true;
        }
        return {
            status: 'written' as const,
            afterCommit: applyRuntimeEffect,
            afterAmbiguousCommit: applyRuntimeEffect,
            postCommitEffect: { kind: 'runtime-graph' as const, remediation: 'repair' as const },
        };
    },
    describe: (action, context) => {
        const deviceId = ensureDeviceId(action);
        const track = resolveDescribeTrack(action.payload.trackId, context);
        const inversePayload: {
            deviceId: string;
            expectedTrackId?: string;
            expectedDeviceIds?: readonly string[];
            expectedFrozen?: boolean;
        } = { deviceId };
        if (action.payload.expectedDeviceIds) {
            const expectedDeviceIds = [...action.payload.expectedDeviceIds];
            let deviceIndex = expectedDeviceIds.length;
            if (action.payload.afterDeviceId) {
                const anchorIndex = expectedDeviceIds.indexOf(action.payload.afterDeviceId);
                if (anchorIndex >= 0) {
                    deviceIndex = anchorIndex + 1;
                }
            }
            expectedDeviceIds.splice(deviceIndex, 0, deviceId);
            inversePayload.expectedTrackId = action.payload.trackId;
            inversePayload.expectedDeviceIds = expectedDeviceIds;
        } else {
            // Without expecteds, removeDevice's canReapplyAfterDivergence
            // returns false and any atomic batch containing this action is
            // rejected ("Action compensation is not guarded inside an atomic
            // batch: addDevice"). A describe-time chain snapshot would be
            // stale by undo time — earlier batch actions may have mutated the
            // chain, and an afterDeviceId-only payload inserts mid-chain — so
            // the placeholder is finalized from the actual post-add chain in
            // execute (the array is shared by reference with the inverse).
            const expectedDeviceIds: string[] = [];
            pendingBareChains.set(action, expectedDeviceIds);
            inversePayload.expectedTrackId = action.payload.trackId;
            inversePayload.expectedDeviceIds = expectedDeviceIds;
        }
        const expectedFrozen = action.payload.expectedFrozen ?? track?.frozen;
        if (typeof expectedFrozen === 'boolean') {
            inversePayload.expectedFrozen = expectedFrozen;
        }
        return {
            label: `Add ${action.payload.deviceType}`,
            inverseAction: { type: 'removeDevice', payload: inversePayload },
            redoAction: describeAddDeviceRedoAction(action, deviceId, track),
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
