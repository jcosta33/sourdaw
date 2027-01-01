import {
    deactivateTrackStrip,
    engineParameterAdmissionRegistry,
    getTrackStrip,
    hostsPadOutputs,
    initializeTrackStripFromSnapshot,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { projectBacteriaConstructionParameterIds } from '#/utils/bacteriaParameterReplay';
import { createHandler } from '#/utils/createHandler';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type DeviceChainTopologySnapshot } from '../../events/arrangementTrackSnapshots';
import { type DeviceSnapshot } from '../../models/DeviceSnapshot';
import { getTrackEligibility, shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { type Track } from '../../stores/trackStore';
import { compileTrackStripInitializationSnapshot } from '../../useCases/compileTrackStripInitializationSnapshot';
import { applyDeviceChainRuntimeDelta } from '../../useCases/device/applyDeviceChainRuntimeDelta';
import { hasLiveProjectHostTrack } from '../../useCases/device/hasLiveProjectHostTrack';
import {
    getRuntimeDeviceDeltaPostCommitFailure,
    type RuntimeDeviceDeltaPostCommitError,
} from '../../useCases/device/runtimeDeviceDeltaPostCommit';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { findPresetById } from '../../useCases/preset/findPresetById';
import { matchesMaterializedPresetDevices } from '../../useCases/preset/matchesMaterializedPresetDevices';
import { TOASTER_DEFAULT_PRESET_ID } from '../../useCases/preset/sidebarInstrumentPresets';
import { runtimeGraphTopology } from '../../useCases/runtimeGraphTopology';
import { updateTrack } from '../../useCases/updateTrack';
import { getPlannedTrackState } from '../getPlannedTrackState';
import {
    forgettingDiscardedPluginStates,
    overlayDiscardedDevicePluginStates,
    recordDiscardedDevicePluginStates,
} from '../track/discardedPluginStateCarry';

import { toPresetProjectDevices } from './toPresetProjectDevices';

type LoadPresetAction = Extract<AppAction, { type: 'loadPreset' }>;
type RuntimeDeviceDeltaResult = ReturnType<typeof applyDeviceChainRuntimeDelta>;

function findUniqueTrack(trackId: string): Track | null {
    const matches = (getTrackStoreState()?.tracks ?? []).filter((track) => track.id === trackId);
    return matches.length === 1 ? (matches[0] ?? null) : null;
}

function hasUniqueDeviceIds(devices: readonly { id: string }[]): boolean {
    return new Set(devices.map((device) => device.id)).size === devices.length;
}

function hasStructuralExpectedBefore(trackId: string, expectedBefore: DeviceChainTopologySnapshot): boolean {
    return (
        trackId.trim().length > 0 &&
        expectedBefore.id === trackId &&
        hasUniqueDeviceIds(expectedBefore.devices) &&
        expectedBefore.devices.every(
            (device) =>
                device.id.trim().length > 0 &&
                device.type.trim().length > 0 &&
                device.parameterIds.every((id) => id.trim().length > 0) &&
                new Set(device.parameterIds).size === device.parameterIds.length
        )
    );
}

function isValidReplacementDevice(device: DeviceSnapshot): boolean {
    return (
        device.id.length > 0 &&
        device.id.length <= 128 &&
        device.type.length > 0 &&
        device.type.length <= 128 &&
        device.name.trim().length > 0 &&
        device.name.length <= 256 &&
        Object.entries(device.parameterValues).every(
            ([parameterId, value]) => parameterId.length > 0 && parameterId.length <= 128 && Number.isFinite(value)
        )
    );
}

function resolveReplacement(
    input: {
        trackId: string;
        expectedBefore: DeviceChainTopologySnapshot;
        expectedFrozen: boolean;
        devices: readonly DeviceSnapshot[];
        expectedProjectRevision?: string;
    },
    context?: HandlerValidationContext
): Track | null {
    if (input.expectedProjectRevision !== undefined && input.expectedProjectRevision !== captureProjectRevision()) {
        return null;
    }
    const current = findUniqueTrack(input.trackId);
    const planned = context ? getPlannedTrackState(context, input.trackId) : current;
    if (
        !planned ||
        (!current && !context) ||
        !getTrackEligibility(planned.kind).acceptsDeviceUpdate ||
        planned.frozen !== input.expectedFrozen ||
        (current !== null && !hasUniqueDeviceIds(current.devices)) ||
        !hasUniqueDeviceIds(planned.devices) ||
        !hasUniqueDeviceIds(input.devices) ||
        input.devices.length > 64 ||
        input.devices.some((device) => !isValidReplacementDevice(device)) ||
        !runtimeGraphTopology.matchesNode(planned, input.expectedBefore)
    ) {
        return null;
    }
    return current ?? planned;
}

/**
 * A preset load always installs at least one device. Its restoring inverse
 * may legitimately put back an empty chain, such as a new Toaster folder's.
 */
function hasPresetDevices(action: LoadPresetAction): boolean {
    return action.payload.devices.length > 0;
}

function createReplacementTopology(before: Track, replacementDevices: readonly DeviceSnapshot[]): Track {
    return { ...before, devices: toPresetProjectDevices(replacementDevices) };
}

function isReplacementStillAuthoritative(after: Track): boolean {
    const current = findUniqueTrack(after.id);
    return current !== null && runtimeGraphTopology.matchesNode(current, runtimeGraphTopology.createNode(after));
}

function initializeMissingLiveStrip(target: Track): RuntimeDeviceDeltaResult {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const snapshot = compileTrackStripInitializationSnapshot(target, tracks);
    if (!snapshot) {
        return {
            acceptance: 'rejected',
            application: 'not-applied',
            reason: `Cannot initialize preset runtime strip for track ${target.id}`,
        };
    }
    return initializeTrackStripFromSnapshot(snapshot);
}

function deactivateLiveStrip(trackId: string): void {
    try {
        deactivateTrackStrip(trackId);
    } catch (error) {
        throw new Error(
            `Runtime strip removal failed for track ${trackId}: ${String(error)}; manual repair is required`,
            { cause: error }
        );
    }
}

function createPostCommitRuntimeEffect(
    before: Track,
    after: Track,
    batchContext?: Pick<HandlerValidationContext, 'actions' | 'actionIndex'>
): () => void {
    let failure: RuntimeDeviceDeltaPostCommitError | undefined;
    let leftStripSettled = !shouldCreateLiveTrackStrip(before, hostsPadOutputs);

    /**
     * Whether the runtime result landed. A void delta for a track the same
     * commit removed did not; a failure is kept so a retry re-throws it.
     */
    function settleRuntimeResult(result: RuntimeDeviceDeltaResult): boolean {
        if (result.acceptance === 'superseded' && result.application === 'not-applied') {
            return false;
        }
        if (result.acceptance !== 'superseded') {
            const presetFailure = getRuntimeDeviceDeltaPostCommitFailure(result, 'Preset');
            if (presetFailure) {
                failure = presetFailure;
                throw failure;
            }
        }
        return true;
    }

    /**
     * A chain that needs no live strip (a restore that empties a Toaster
     * folder) still owes the strip its old chain built. A track the same
     * commit removed leaves it to the removing action. When a later action in
     * the commit makes the track live again, the delta composes the live strip
     * straight to final project truth, so that action's own delta discharges
     * and writes the parameters. Otherwise the strip is torn down, as device
     * removal does.
     */
    function settleStripLeftByNonLiveChain(): void {
        if (!getTrackStrip(after.id) || !hasLiveProjectHostTrack(after.id)) {
            return;
        }
        const authoritativeTrack = findUniqueTrack(after.id);
        if (!authoritativeTrack) {
            return;
        }
        if (shouldCreateLiveTrackStrip(authoritativeTrack, hostsPadOutputs)) {
            settleRuntimeResult(
                applyDeviceChainRuntimeDelta({ before, after, operation: 'replace-device-chain', batchContext })
            );
            return;
        }
        deactivateLiveStrip(after.id);
    }

    return () => {
        if (failure) {
            throw failure;
        }
        if (!shouldCreateLiveTrackStrip(after, hostsPadOutputs)) {
            if (!leftStripSettled) {
                settleStripLeftByNonLiveChain();
                leftStripSettled = true;
            }
            return;
        }
        // This effect runs after the whole batch commits, so a later action in
        // the same commit may have removed the host track. Both branches below
        // are unsound once it is gone, and each is guarded on its own terms:
        // the delta reports itself `superseded`, while strip initialization
        // never consults project truth at all and would build a strip nothing
        // owns for a track that no longer exists.
        const liveStrip = getTrackStrip(after.id);
        if (!liveStrip && !hasLiveProjectHostTrack(after.id)) {
            return;
        }
        const authoritativeTarget = findUniqueTrack(after.id);
        let runtimeTarget = authoritativeTarget ?? after;
        let result: RuntimeDeviceDeltaResult;
        if (liveStrip) {
            result = applyDeviceChainRuntimeDelta({
                before,
                after,
                operation: 'replace-device-chain',
                batchContext,
            });
        } else if (!authoritativeTarget) {
            result = {
                acceptance: 'rejected',
                application: 'not-applied',
                reason: `Cannot initialize preset runtime strip for track ${after.id}`,
            };
        } else {
            runtimeTarget = authoritativeTarget;
            result = initializeMissingLiveStrip(authoritativeTarget);
        }
        if (!settleRuntimeResult(result)) {
            return;
        }
        if (result.application === 'discharged' && !isReplacementStillAuthoritative(after)) {
            return;
        }
        // Parameter controls are intentionally separate from the topology
        // delta. They run only after the exact live chain was accepted.
        for (const device of runtimeTarget.devices) {
            for (const [parameterId, value] of orderDeviceParametersForReplay(
                device.type,
                engineParameterAdmissionRegistry.resolve(device)
            )) {
                updateDeviceParam(runtimeTarget.id, device.id, parameterId, value);
            }
        }
    };
}

function executeReplacement(
    input: {
        trackId: string;
        expectedBefore: DeviceChainTopologySnapshot;
        expectedFrozen: boolean;
        replacementDevices: readonly DeviceSnapshot[];
        expectedProjectRevision?: string;
    },
    batchContext?: Pick<HandlerValidationContext, 'actions' | 'actionIndex'>
) {
    const current = resolveReplacement(
        {
            trackId: input.trackId,
            expectedBefore: input.expectedBefore,
            expectedFrozen: input.expectedFrozen,
            devices: input.replacementDevices,
            expectedProjectRevision: input.expectedProjectRevision,
        },
        undefined
    );
    if (!current) {
        return { status: 'conflict' as const };
    }
    const before = structuredClone(current);
    const after = createReplacementTopology(before, input.replacementDevices);
    updateTrack(before.id, () => after);
    const applyRuntimeEffect = createPostCommitRuntimeEffect(before, after, batchContext);
    return {
        status: 'written' as const,
        afterCommit: applyRuntimeEffect,
        afterAmbiguousCommit: applyRuntimeEffect,
    };
}

function expectedAfterTopology(action: LoadPresetAction): DeviceChainTopologySnapshot {
    return {
        id: action.payload.trackId,
        kind: action.payload.expectedBefore.kind,
        devices: action.payload.devices.map((device) => ({
            id: device.id,
            type: device.type,
            ...(device.externalInstanceId ? { externalInstanceId: device.externalInstanceId } : {}),
            parameterIds: projectBacteriaConstructionParameterIds(device.type, device.parameterValues),
        })),
    };
}

/**
 * A batch describes every member before any executes, so a load onto a track
 * an earlier `addTrack` creates reads that track's planned chain, the same
 * projection `validate` admits it against.
 */
function describeLoadPreset(action: LoadPresetAction, context?: HandlerValidationContext) {
    const current = context
        ? getPlannedTrackState(context, action.payload.trackId)
        : findUniqueTrack(action.payload.trackId);
    const inverseAction =
        current && runtimeGraphTopology.matchesNode(current, action.payload.expectedBefore)
            ? {
                  type: 'restorePresetDeviceChain' as const,
                  payload: {
                      trackId: action.payload.trackId,
                      expectedBefore: expectedAfterTopology(action),
                      expectedFrozen: action.payload.expectedFrozen,
                      replacementDevices: structuredClone(current.devices),
                  },
              }
            : null;
    const preset = findPresetById(action.payload.presetId);
    return {
        label: preset ? `Load preset "${preset.name}"` : `Load preset ${action.payload.presetId}`,
        inverseAction,
    };
}

export const handleLoadPreset = createHandler<'loadPreset'>({
    // Proven by the canReportConflict registry honesty spec; enables undo/redo step-over (#2881/#2878).
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.presetId.trim().length > 0 &&
        typeof action.payload.expectedFrozen === 'boolean' &&
        hasPresetDevices(action) &&
        action.payload.devices.length <= 64 &&
        hasUniqueDeviceIds(action.payload.devices) &&
        action.payload.devices.every(isValidReplacementDevice) &&
        hasStructuralExpectedBefore(action.payload.trackId, action.payload.expectedBefore),
    validate: (action, context) => {
        const preset = findPresetById(action.payload.presetId);
        return (
            preset !== null &&
            hasPresetDevices(action) &&
            matchesMaterializedPresetDevices(preset, action.payload.devices, context.replaysRecordedHistory) &&
            resolveReplacement(
                {
                    trackId: action.payload.trackId,
                    expectedBefore: action.payload.expectedBefore,
                    expectedFrozen: action.payload.expectedFrozen,
                    devices: action.payload.devices,
                    expectedProjectRevision: action.payload.expectedProjectRevision,
                },
                context
            ) !== null
        );
    },
    execute: (action, context) => {
        if (action.payload.presetId === TOASTER_DEFAULT_PRESET_ID && !context?.replaysRecordedHistory) {
            const preset = findPresetById(action.payload.presetId);
            if (!preset || !matchesMaterializedPresetDevices(preset, action.payload.devices)) {
                return { status: 'conflict' };
            }
        }
        const replacedTrack = resolveReplacement(
            {
                trackId: action.payload.trackId,
                expectedBefore: action.payload.expectedBefore,
                expectedFrozen: action.payload.expectedFrozen,
                devices: action.payload.devices,
                expectedProjectRevision: action.payload.expectedProjectRevision,
            },
            undefined
        );
        if (!hasPresetDevices(action) || replacedTrack === null) {
            return { status: 'conflict' };
        }
        // A redo replays this load with the first run's chain snapshot; a save since
        // the undo moved the replaced plugins' state past it.
        if (context?.undoEntryId !== undefined) {
            recordDiscardedDevicePluginStates(context.undoEntryId, replacedTrack.devices);
        }
        // The first application consumes the collaboration revision proof. The
        // guarded inverse and redo retain their exact topology fingerprints.
        delete action.payload.expectedProjectRevision;
        return executeReplacement(
            {
                trackId: action.payload.trackId,
                expectedBefore: action.payload.expectedBefore,
                expectedFrozen: action.payload.expectedFrozen,
                replacementDevices: action.payload.devices,
            },
            context
        );
    },
    describe: describeLoadPreset,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});

export const handleRestorePresetDeviceChain = createHandler<'restorePresetDeviceChain'>({
    // Proven by the canReportConflict registry honesty spec; enables undo/redo step-over (#2881/#2878).
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        typeof action.payload.expectedFrozen === 'boolean' &&
        action.payload.replacementDevices.length <= 64 &&
        hasUniqueDeviceIds(action.payload.replacementDevices) &&
        action.payload.replacementDevices.every(isValidReplacementDevice) &&
        hasStructuralExpectedBefore(action.payload.trackId, action.payload.expectedBefore),
    // The load this undoes recorded the plugin state a save captured after the snapshot was taken.
    materializeCommandArguments: (action, context) => {
        if (context?.undoEntryId !== undefined) {
            action.payload.replacementDevices = overlayDiscardedDevicePluginStates(
                context.undoEntryId,
                action.payload.replacementDevices
            );
        }
    },
    validate: (action, context) =>
        resolveReplacement(
            {
                trackId: action.payload.trackId,
                expectedBefore: action.payload.expectedBefore,
                expectedFrozen: action.payload.expectedFrozen,
                devices: action.payload.replacementDevices,
            },
            context
        ) !== null,
    execute: (action, context) => {
        const result = executeReplacement(
            {
                trackId: action.payload.trackId,
                expectedBefore: action.payload.expectedBefore,
                expectedFrozen: action.payload.expectedFrozen,
                replacementDevices: action.payload.replacementDevices,
            },
            context
        );
        if (result.status === 'conflict') {
            return result;
        }
        return { ...result, afterCommit: forgettingDiscardedPluginStates(context?.undoEntryId, result.afterCommit) };
    },
    describe: () => ({ label: 'Restore preset device chain' }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
