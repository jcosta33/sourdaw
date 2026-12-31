import { logger } from '#/infra/logger/appLogger';
import { captureDevicePatchCommitValidation, setDeviceParameter } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { executeUserAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { createDeviceAutomationTargetId } from '#/utils/automationDeviceTarget';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type CrustStreamingPresetAction } from '../events/crustAppActions';
import { DEFAULT_CRUST_PATCH, type CrustStreamingPreset, isCrustStreamingPreset } from '../models/CrustPatch';
import { getCrustStreamingPresetCeiling } from '../models/CrustStreamingPresets';

import { crustPresetPreviewAuthority } from './createCrustParameterGesture';
import { readCrustFactoryPresetTarget } from './readCrustFactoryPresetTarget';

type CrustTargetOwner = NonNullable<ReturnType<typeof readCrustFactoryPresetTarget>>;
type PendingStreamingPreset = { choice: symbol; promise: Promise<boolean> };
type Origin = {
    owner: CrustTargetOwner;
    identity: ReturnType<typeof captureProjectIdentity>;
    transition: ReturnType<typeof captureProjectTransitionAuthority>;
};

const latestChoiceByDevice = new Map<string, symbol>();
const pendingByDevice = new Map<string, PendingStreamingPreset>();

function currentOwner(deviceId: string, origin: Origin) {
    const current = readCrustFactoryPresetTarget(deviceId);
    const { owner } = origin;
    if (
        !origin.transition.isCurrent() ||
        captureProjectIdentity() !== origin.identity ||
        !current ||
        current.trackId !== owner.trackId ||
        current.trackObjectId !== owner.trackObjectId ||
        current.deviceObjectId !== owner.deviceObjectId ||
        !valuesEqual(current.deviceIds, owner.deviceIds)
    ) {
        return null;
    }
    return current;
}

function readSelection(owner: CrustTargetOwner, presetId: CrustStreamingPreset) {
    const prior = owner.state.deviceState;
    if (prior && prior.version !== 1) {
        notifyUser('This Crust loudness target was saved by a newer version and cannot be changed here.', 'warning');
        return null;
    }
    const rawTarget = prior?.data.streamingPreset;
    if (prior && Object.hasOwn(prior.data, 'streamingPreset') && !isCrustStreamingPreset(rawTarget)) {
        notifyUser('This Crust loudness target is not recognized and cannot be changed here.', 'warning');
        return null;
    }
    const before = {
        ceiling: owner.state.parameterValues.ceiling ?? null,
        streamingPreset: isCrustStreamingPreset(rawTarget) ? rawTarget : null,
    };
    const ceiling = getCrustStreamingPresetCeiling(presetId, before.ceiling);
    return { before, after: { ceiling, streamingPreset: presetId } };
}

async function commitStreamingPreset(
    deviceId: string,
    presetId: CrustStreamingPreset,
    choice: symbol,
    origin: Origin
): Promise<boolean> {
    const owner = currentOwner(deviceId, origin);
    if (!owner) {
        notifyUser('Could not change the loudness target. The Crust device is no longer editable.', 'warning');
        return false;
    }
    const selection = readSelection(owner, presetId);
    const authority = captureDevicePatchCommitValidation({
        trackId: owner.trackId,
        deviceId,
        parameterIds: ['ceiling'],
        deviceStateDataKeys: ['streamingPreset'],
        requireCurrentProjection: true,
    });
    if (!selection || !authority) {
        return false;
    }
    const payload: CrustStreamingPresetAction['payload'] = {
        kind: 'streaming',
        deviceId,
        trackId: owner.trackId,
        trackObjectId: owner.trackObjectId,
        deviceObjectId: owner.deviceObjectId,
        deviceIds: owner.deviceIds,
        targetId: presetId,
        ...selection,
    };
    const changesCeiling = selection.before.ceiling !== selection.after.ceiling;
    const writesCeiling =
        presetId !== 'custom' && (changesCeiling || !crustPresetPreviewAuthority.hasPreview(deviceId, 'ceiling'));
    const runtime = writesCeiling
        ? captureDeviceParameterRuntimeWriteAuthority(owner.trackId, deviceId, 'ceiling')
        : null;
    const recording = writesCeiling
        ? captureTouchAutomationRecordingAuthority(owner.trackId, createDeviceAutomationTargetId(deviceId, 'ceiling'))
        : null;
    const status = { committed: false, observed: false, sampled: false };
    const sampleForward = (): void => {
        if (!runtime || !recording) {
            return;
        }
        const current = currentOwner(deviceId, origin);
        if (
            !current ||
            current.state.deviceState?.version !== 1 ||
            current.state.deviceState.data.streamingPreset !== presetId ||
            current.state.parameterValues.ceiling !== selection.after.ceiling ||
            !runtime.canCommit()
        ) {
            return;
        }
        const accepted = setDeviceParameter(deviceId, 'ceiling', selection.after.ceiling ?? DEFAULT_CRUST_PATCH.ceiling, {
            transient: true,
            runtimeOwner: runtime.owner,
            automationRecordingOwner: recording.owner,
        });
        if (!accepted) {
            throw new Error('Crust loudness target runtime update was refused');
        }
        status.sampled = true;
    };
    const runtimeOptions =
        runtime === null
            ? {}
            : {
                  deviceParameterRuntimeAuthority: {
                      trackId: owner.trackId,
                      deviceId,
                      paramId: 'ceiling',
                      owner: runtime.owner,
                      isCurrent: () => !status.sampled && runtime.canCommit(),
                  },
              };
    try {
        await executeUserAppAction(
            { type: 'setCrustFactoryPreset', payload },
            {
                skipMacroRecording: true,
                ...runtimeOptions,
                observeMaterializedAction: () => {
                    status.observed = true;
                },
                onCommitted: () => {
                    status.committed = true;
                    sampleForward();
                },
                shouldExecute: () => {
                    if (latestChoiceByDevice.get(deviceId) !== choice) {
                        return false;
                    }
                    if (!currentOwner(deviceId, origin) || !authority.isCurrent()) {
                        notifyUser(
                            'This Crust device changed before the loudness target could be saved. Try again.',
                            'warning'
                        );
                        return false;
                    }
                    return runtime === null || runtime.canCommit();
                },
            }
        );
        if (
            !status.committed &&
            status.observed &&
            valuesEqual(selection.before, selection.after) &&
            authority.isCurrent()
        ) {
            sampleForward();
            return true;
        }
    } catch (error) {
        logger.error(new Error('Crust loudness target update failed', { cause: error }));
        const message = isAppActionCommittedError(error)
            ? 'The loudness target was saved, but Crust could not finish applying it.'
            : 'Could not save the loudness target.';
        notifyUser(message, isAppActionCommittedError(error) ? 'warning' : 'error');
        return false;
    } finally {
        try {
            if (recording) {
                if (status.sampled) {
                    recording.release();
                } else {
                    recording.discard();
                }
            }
        } finally {
            runtime?.release();
        }
    }
    return status.committed && latestChoiceByDevice.get(deviceId) === choice;
}

export function setCrustStreamingPreset(deviceId: string, presetId: string): Promise<boolean> {
    if (!isCrustStreamingPreset(presetId)) {
        return Promise.resolve(false);
    }
    const owner = readCrustFactoryPresetTarget(deviceId);
    if (!owner) {
        notifyUser('Could not change the loudness target. The Crust device is no longer editable.', 'warning');
        return Promise.resolve(false);
    }
    const origin: Origin = {
        owner,
        identity: captureProjectIdentity(),
        transition: captureProjectTransitionAuthority(),
    };
    const choice = Symbol();
    latestChoiceByDevice.set(deviceId, choice);
    const previous = pendingByDevice.get(deviceId)?.promise;
    const task = (async (): Promise<boolean> => {
        try {
            if (previous) {
                try {
                    await previous;
                } catch (error) {
                    logger.error(new Error('Prior Crust loudness target write failed', { cause: error }));
                }
            }
            if (latestChoiceByDevice.get(deviceId) !== choice) {
                return false;
            }
            return await commitStreamingPreset(deviceId, presetId, choice, origin);
        } finally {
            if (pendingByDevice.get(deviceId)?.choice === choice) {
                pendingByDevice.delete(deviceId);
            }
            if (latestChoiceByDevice.get(deviceId) === choice) {
                latestChoiceByDevice.delete(deviceId);
            }
        }
    })();
    pendingByDevice.set(deviceId, { choice, promise: task });
    return task;
}
