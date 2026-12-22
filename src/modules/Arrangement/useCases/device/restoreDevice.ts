import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';

import { withSaveWrittenDeviceFieldsFrom } from '../../models/SaveWrittenDeviceFields';
import { getTrackState } from '../../repositories/track/getTrackState';
import { updateTrack } from '../../repositories/track/updateTrack';
import { resolveEligibleDeviceWriteTarget } from '../../stores/resolveEligibleDeviceWriteTarget';
import { getTrackEligibility, shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { projectTrackToLiveStrip } from '../projectTrackToLiveStrip';

import { applyDeviceChainRuntimeDelta } from './applyDeviceChainRuntimeDelta';
import { getRuntimeDeviceDeltaPostCommitFailure } from './runtimeDeviceDeltaPostCommit';

import type { HandlerValidationContext } from '#/utils/handlerContract';
import type { DeviceSnapshot } from '../../models/DeviceSnapshot';
import type { Device } from '../../models/Track';

type RestoreDeviceInput = {
    trackId: string;
    deviceSnapshot: DeviceSnapshot;
    deviceIndex: number;
};

type RestoreDeviceOptions = {
    deferRuntimeEffects?: boolean;
    batchContext?: Pick<HandlerValidationContext, 'actions' | 'actionIndex'>;
};

type DeferredRestoreDeviceOutput = {
    outcome: 'written';
    afterCommit: () => void;
    afterAmbiguousCommit: () => void;
};

export function restoreDevice(input: RestoreDeviceInput): 'written' | 'conflict';
export function restoreDevice(
    input: RestoreDeviceInput,
    options: RestoreDeviceOptions & { deferRuntimeEffects: true }
): DeferredRestoreDeviceOutput | 'conflict';
export function restoreDevice(
    { trackId, deviceSnapshot, deviceIndex }: RestoreDeviceInput,
    options?: RestoreDeviceOptions
): DeferredRestoreDeviceOutput | 'written' | 'conflict' {
    const state = getTrackState();
    if (!state || !Number.isInteger(deviceIndex)) {
        return 'conflict';
    }
    const matchingTracks = state.tracks.filter((track) => track.id === trackId);
    const track = matchingTracks.length === 1 ? matchingTracks[0] : undefined;
    if (!track || !getTrackEligibility(track.kind).acceptsDeviceAdd) {
        return 'conflict';
    }
    if (deviceIndex < 0 || deviceIndex > track.devices.length) {
        return 'conflict';
    }
    if (state.tracks.some((candidate) => candidate.devices.some((device) => device.id === deviceSnapshot.id))) {
        return 'conflict';
    }

    const device: Device = {
        id: deviceSnapshot.id,
        name: deviceSnapshot.name,
        type: deviceSnapshot.type,
        bypassed: deviceSnapshot.bypassed,
        parameterValues: { ...deviceSnapshot.parameterValues },
        ...(deviceSnapshot.externalPluginId !== undefined ? { externalPluginId: deviceSnapshot.externalPluginId } : {}),
        ...(deviceSnapshot.externalInstanceId !== undefined
            ? { externalInstanceId: deviceSnapshot.externalInstanceId }
            : {}),
        ...(deviceSnapshot.externalStateChunk !== undefined
            ? { externalStateChunk: deviceSnapshot.externalStateChunk }
            : {}),
        ...withSaveWrittenDeviceFieldsFrom({}, { externalPluginPortableId: deviceSnapshot.externalPluginPortableId }),
        // Undoing a device removal has to bring its state back with it, or the
        // restored device reads as one that never wrote state and silently resets to
        // its module default — losing the kit the removal was supposed to be undoing.
        ...(deviceSnapshot.deviceState !== undefined ? { deviceState: deviceSnapshot.deviceState } : {}),
    };
    const beforeTrack = structuredClone(track);
    let afterTrack = beforeTrack;
    const wasLive = shouldCreateLiveTrackStrip(track, hostsPadOutputs);
    const activatesFolderStrip = !wasLive && track.kind === 'folder' && hostsPadOutputs(device.type);
    updateTrack(trackId, (current) => {
        const devices = [...current.devices];
        devices.splice(deviceIndex, 0, device);
        const updatedTrack = { ...current, devices };
        afterTrack = structuredClone(updatedTrack);
        return updatedTrack;
    });

    let postCommitFailure: Error | undefined;

    function projectExactTrack(targetTrackId: string): void {
        const result = projectTrackToLiveStrip({ trackId: targetTrackId, activateDormantExternalPlugins: true });
        const failure = getRuntimeDeviceDeltaPostCommitFailure(
            result ?? {
                acceptance: 'rejected',
                application: 'not-applied',
                reason: `Restored device strip initialization did not produce an outcome for ${targetTrackId}`,
            }
        );
        if (failure) {
            throw failure;
        }
    }

    function reconcileRuntime(): void {
        if (postCommitFailure) {
            throw postCommitFailure;
        }
        const committedState = getTrackState();
        const target = resolveEligibleDeviceWriteTarget(device.id);
        const committedTrack = committedState?.tracks.find((candidate) => candidate.id === trackId);
        const committedDevice = committedTrack?.devices.find((candidate) => candidate.id === device.id);
        if (
            !committedState ||
            target.status !== 'eligible' ||
            target.trackId !== trackId ||
            !committedTrack ||
            !committedDevice ||
            !shouldCreateLiveTrackStrip(committedTrack, hostsPadOutputs)
        ) {
            return;
        }
        try {
            if (wasLive) {
                const result = applyDeviceChainRuntimeDelta({
                    before: beforeTrack,
                    after: afterTrack,
                    operation: 'add-device',
                    batchContext: options?.batchContext,
                });
                if (result.acceptance === 'superseded' && result.application === 'not-applied') {
                    return;
                }
                if (result.acceptance !== 'superseded') {
                    const failure = getRuntimeDeviceDeltaPostCommitFailure(result);
                    if (failure) {
                        throw failure;
                    }
                }
                // Other inverses in this transaction may have changed the restored
                // controls or plugin state after the removal snapshot was inserted.
                projectTrackToLiveStrip({
                    mode: 'device-controls',
                    trackId,
                    deviceId: committedDevice.id,
                    activateDormantExternalPlugins: true,
                });
            } else {
                projectExactTrack(trackId);
            }
            if (activatesFolderStrip) {
                for (const child of committedState.tracks) {
                    if (child.parentId === trackId && shouldCreateLiveTrackStrip(child, hostsPadOutputs)) {
                        projectExactTrack(child.id);
                    }
                }
            }
        } catch (error) {
            postCommitFailure = error instanceof Error ? error : new Error(String(error));
            throw postCommitFailure;
        }
    }
    if (options?.deferRuntimeEffects) {
        return {
            outcome: 'written',
            afterCommit: reconcileRuntime,
            afterAmbiguousCommit: reconcileRuntime,
        };
    }
    reconcileRuntime();
    return 'written';
}
