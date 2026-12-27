import { logger } from '#/infra/logger/appLogger';
import { hostsPadOutputs, nativeLiveGraphSessionSplice, reportLatency } from '#/modules/AudioEngine/useCases';
import { activateExternalPlugin, findSupportedPlugin } from '#/modules/PluginHost/useCases';
import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { type Device, type Track } from '../../stores/trackStore';
import { addTrack } from '../../useCases/addTrack';
import { captureHostedPluginReloadIdentity } from '../../useCases/captureHostedPluginReloadIdentity';
import { addExternalDevice } from '../../useCases/device/addExternalDevice';
import { applyDeviceChainRuntimeDelta } from '../../useCases/device/applyDeviceChainRuntimeDelta';
import {
    getRuntimeDeviceDeltaPostCommitFailure,
    type RuntimeDeviceDeltaPostCommitError,
} from '../../useCases/device/runtimeDeviceDeltaPostCommit';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { hostedPluginProjectIdentity } from '../../useCases/hostedPluginProjectIdentity';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

function isCommittedExternalDeviceStillAuthoritative(trackId: string, committedDevice: Device): boolean {
    const currentOwners = getTrackStoreState()?.tracks.filter((track) => track.id === trackId) ?? [];
    if (currentOwners.length !== 1) {
        return false;
    }
    const currentTrack = currentOwners[0];
    if (!currentTrack) {
        return false;
    }
    return currentTrack.devices.some(
        (candidate) =>
            candidate.id === committedDevice.id &&
            candidate.type === 'external-plugin' &&
            candidate.externalPluginId === committedDevice.externalPluginId &&
            candidate.externalInstanceId === committedDevice.externalInstanceId
    );
}

/**
 * Fire-and-forget: the activation this answers has already succeeded, and a
 * strip that could not take the plugin has told the musician itself. Letting a
 * splice failure out here would route an intact graph to repair (#3575).
 */
function spliceIntoRollingNativeGraph(instanceId: string): void {
    void nativeLiveGraphSessionSplice({ instanceId }).catch((error: unknown) => {
        logger.warn(`[Arrangement] splicing ${instanceId} into the rolling native graph failed: ${String(error)}`);
    });
}

function createPluginRuntimeEffect(
    committedBefore: Track,
    committedDevice: Device,
    projectId: string | undefined,
    context?: HandlerValidationContext
): () => Promise<void> {
    const committedTrackId = committedBefore.id;
    const after = { ...committedBefore, devices: [...committedBefore.devices, committedDevice] };
    const externalPluginId = committedDevice.externalPluginId;
    const externalInstanceId = committedDevice.externalInstanceId;
    let postCommitFailure: RuntimeDeviceDeltaPostCommitError | undefined;
    let runtimeDeltaApplied = false;
    let pluginActivationSettled = false;
    function admitRuntimeDeviceDelta(): boolean {
        if (postCommitFailure) {
            throw postCommitFailure;
        }
        if (runtimeDeltaApplied) {
            return true;
        }
        const result = applyDeviceChainRuntimeDelta({
            before: committedBefore,
            after,
            operation: 'add-device',
            batchContext: context,
        });
        // A later action in this commit may have removed the host track.
        // Its retired strip cannot receive a new native plugin instance.
        if (result.acceptance === 'superseded' && result.application === 'not-applied') {
            return false;
        }
        if (result.acceptance !== 'superseded') {
            const runtimeFailure = getRuntimeDeviceDeltaPostCommitFailure(result);
            if (runtimeFailure) {
                postCommitFailure = runtimeFailure;
                throw postCommitFailure;
            }
        }
        runtimeDeltaApplied = true;
        return true;
    }

    async function applyRuntimeEffect(): Promise<void> {
        if (!admitRuntimeDeviceDelta() || pluginActivationSettled) {
            return;
        }
        if (!externalPluginId || !externalInstanceId) {
            throw new Error(
                `External device ${committedDevice.id} is missing its plugin host identity after project commit`
            );
        }
        if (
            (projectId !== undefined && projectId !== hostedPluginProjectIdentity.read()) ||
            !isCommittedExternalDeviceStillAuthoritative(committedTrackId, committedDevice)
        ) {
            pluginActivationSettled = true;
            return;
        }
        const reloadIdentity = captureHostedPluginReloadIdentity(projectId, committedTrackId, committedDevice);
        const activation = await activateExternalPlugin({
            pluginId: externalPluginId,
            portableId: committedDevice.externalPluginPortableId,
            pluginName: committedDevice.name,
            instanceId: externalInstanceId,
            reloadIdentity,
            onLatencyMs: (latencyMs) => reportLatency(committedDevice.id, latencyMs),
        });
        if (activation.status === 'failed') {
            throw new Error(activation.reason);
        }
        // The chain delta above ran before this instance existed, so a
        // rolling native session built the strip with no body for this
        // device. Only now can it be spliced in; parked, the next play's
        // topology batch does it instead and this exits at once (#3575).
        spliceIntoRollingNativeGraph(externalInstanceId);
        pluginActivationSettled = true;
    }
    return applyRuntimeEffect;
}

export const handleLoadExternalPlugin = createHandler<'loadExternalPlugin'>({
    execute: (alpha, context) => {
        const { pluginId, trackId: providedTrackId } = alpha.payload;
        const plugin = findSupportedPlugin(pluginId);
        if (!plugin) {
            return toHandlerExecutionResult(false);
        }

        let trackId = providedTrackId;
        let didWrite = false;
        if (!trackId) {
            const isInstrument = plugin.category.toLowerCase() === 'instrument';
            const newTrack = addTrack({
                name: plugin.name,
                kind: isInstrument ? 'midi' : 'audio',
            });
            if (!newTrack) {
                return toHandlerExecutionResult(false);
            }
            trackId = newTrack.id;
            didWrite = true;
        }

        const committedTrackId: string = trackId;
        const beforeTrack = getTrackStoreState()?.tracks.find((track) => track.id === committedTrackId);
        const before = beforeTrack ? structuredClone(beforeTrack) : null;
        const device = addExternalDevice(committedTrackId, plugin.id, plugin.name);
        if (!device) {
            return toHandlerExecutionResult(didWrite);
        }
        didWrite = true;
        if (!before || !shouldCreateLiveTrackStrip(before, hostsPadOutputs)) {
            return toHandlerExecutionResult(didWrite);
        }

        const projectId = hostedPluginProjectIdentity.read();
        const applyRuntimeEffect = createPluginRuntimeEffect(before, device, projectId, context);
        return {
            status: 'written' as const,
            afterCommit: applyRuntimeEffect,
            afterAmbiguousCommit: applyRuntimeEffect,
            postCommitEffect: { kind: 'runtime-graph' as const, remediation: 'repair' as const },
        };
    },
    describe: (alpha) => ({ label: `Load external plugin "${alpha.payload.pluginId}"` }),
    undoable: false,
});
