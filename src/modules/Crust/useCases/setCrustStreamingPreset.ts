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
type Selection = NonNullable<ReturnType<typeof readSelection>>;
type CommittedSelection = { origin: Origin; selection: Selection };
type PendingStreamingPreset = {
    choice: symbol;
    promise: Promise<boolean>;
    committed: { value: CommittedSelection | null };
};
type Origin = {
    owner: CrustTargetOwner;
    identity: ReturnType<typeof captureProjectIdentity>;
    transition: ReturnType<typeof captureProjectTransitionAuthority>;
    before: Selection['before'];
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

type DispatchStatus = { committed: boolean; observed: boolean; sampled: boolean };

function releaseSelectionRuntime(
    recording: ReturnType<typeof captureTouchAutomationRecordingAuthority> | null,
    runtime: ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority> | null,
    status: DispatchStatus
): void {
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

type PreparedTargetDispatch = NonNullable<ReturnType<typeof prepareTargetDispatch>>;

function prepareSelectionRuntime(prepared: PreparedTargetDispatch, origin: Origin, status: DispatchStatus) {
    const { owner, selection, payload } = prepared;
    const { deviceId, targetId: presetId } = payload;
    const changesCeiling = selection.before.ceiling !== selection.after.ceiling;
    const writesCeiling =
        presetId !== 'custom' && (changesCeiling || !crustPresetPreviewAuthority.hasPreview(deviceId, 'ceiling'));
    let runtime: ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority> | null = null;
    let recording: ReturnType<typeof captureTouchAutomationRecordingAuthority> | null = null;
    if (writesCeiling) {
        runtime = captureDeviceParameterRuntimeWriteAuthority(owner.trackId, deviceId, 'ceiling');
        recording = captureTouchAutomationRecordingAuthority(
            owner.trackId,
            createDeviceAutomationTargetId(deviceId, 'ceiling')
        );
    }
    function sampleForward(): void {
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
        const accepted = setDeviceParameter(
            deviceId,
            'ceiling',
            selection.after.ceiling ?? DEFAULT_CRUST_PATCH.ceiling,
            {
                transient: true,
                runtimeOwner: runtime.owner,
                automationRecordingOwner: recording.owner,
            }
        );
        if (!accepted) {
            throw new Error('Crust loudness target runtime update was refused');
        }
        status.sampled = true;
    }
    function options() {
        if (!runtime) {
            return {};
        }
        const authority = runtime;
        return {
            deviceParameterRuntimeAuthority: {
                trackId: owner.trackId,
                deviceId,
                paramId: 'ceiling',
                owner: authority.owner,
                isCurrent: () => !status.sampled && authority.canCommit(),
            },
        };
    }
    return {
        sampleForward,
        options: options(),
        canCommit: () => runtime === null || runtime.canCommit(),
        release: () => releaseSelectionRuntime(recording, runtime, status),
    };
}

function acceptsSelectionBaseline(
    selection: Selection,
    origin: Origin,
    predecessor: CommittedSelection | null
): boolean {
    const sameBaseline = valuesEqual(selection.before, origin.before);
    const ownAdvance =
        predecessor !== null &&
        predecessor.origin.identity === origin.identity &&
        predecessor.origin.transition.isCurrent() &&
        predecessor.origin.owner.trackObjectId === origin.owner.trackObjectId &&
        predecessor.origin.owner.deviceObjectId === origin.owner.deviceObjectId &&
        valuesEqual(predecessor.selection.before, origin.before) &&
        valuesEqual(predecessor.selection.after, selection.before);
    return sameBaseline || ownAdvance;
}

function prepareTargetDispatch(
    deviceId: string,
    presetId: CrustStreamingPreset,
    origin: Origin,
    predecessor: CommittedSelection | null
) {
    const owner = currentOwner(deviceId, origin);
    if (!owner) {
        notifyUser('Could not change the loudness target. The Crust device is no longer editable.', 'warning');
        return null;
    }
    const selection = readSelection(owner, presetId);
    if (!selection) {
        return null;
    }
    if (!acceptsSelectionBaseline(selection, origin, predecessor)) {
        notifyUser('This Crust device changed before the loudness target could be saved. Try again.', 'warning');
        return null;
    }
    const authority = captureDevicePatchCommitValidation({
        trackId: owner.trackId,
        deviceId,
        parameterIds: ['ceiling'],
        deviceStateDataKeys: ['streamingPreset'],
        requireCurrentProjection: true,
    });
    if (!authority) {
        return null;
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
    return { owner, selection, authority, payload };
}

type QueuedTargetDispatch = {
    deviceId: string;
    presetId: CrustStreamingPreset;
    choice: symbol;
    origin: Origin;
    predecessor: CommittedSelection | null;
    committed: PendingStreamingPreset['committed'];
};

async function commitStreamingPreset(input: QueuedTargetDispatch): Promise<boolean> {
    const { deviceId, presetId, choice, origin, predecessor, committed } = input;
    const prepared = prepareTargetDispatch(deviceId, presetId, origin, predecessor);
    if (!prepared) {
        return false;
    }
    const { selection, authority, payload } = prepared;
    const status: DispatchStatus = { committed: false, observed: false, sampled: false };
    const runtime = prepareSelectionRuntime(prepared, origin, status);
    try {
        await executeUserAppAction(
            { type: 'setCrustFactoryPreset', payload },
            {
                skipMacroRecording: true,
                ...runtime.options,
                observeMaterializedAction: () => {
                    status.observed = true;
                },
                onCommitted: () => {
                    status.committed = true;
                    committed.value = { origin, selection };
                    runtime.sampleForward();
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
                    return runtime.canCommit();
                },
            }
        );
        if (
            !status.committed &&
            status.observed &&
            valuesEqual(selection.before, selection.after) &&
            authority.isCurrent()
        ) {
            runtime.sampleForward();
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
        runtime.release();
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
    const selected = readSelection(owner, presetId);
    if (!selected) {
        return Promise.resolve(false);
    }
    const origin: Origin = {
        owner,
        before: selected.before,
        identity: captureProjectIdentity(),
        transition: captureProjectTransitionAuthority(),
    };
    const choice = Symbol();
    latestChoiceByDevice.set(deviceId, choice);
    const previous = pendingByDevice.get(deviceId);
    const committed: PendingStreamingPreset['committed'] = { value: null };
    const task = (async (): Promise<boolean> => {
        try {
            if (previous) {
                try {
                    await previous.promise;
                    committed.value = previous.committed.value;
                } catch (error) {
                    logger.error(new Error('Prior Crust loudness target write failed', { cause: error }));
                }
            }
            if (latestChoiceByDevice.get(deviceId) !== choice) {
                return false;
            }
            return await commitStreamingPreset({
                deviceId,
                presetId,
                choice,
                origin,
                predecessor: previous?.committed.value ?? null,
                committed,
            });
        } finally {
            if (pendingByDevice.get(deviceId)?.choice === choice) {
                pendingByDevice.delete(deviceId);
            }
            if (latestChoiceByDevice.get(deviceId) === choice) {
                latestChoiceByDevice.delete(deviceId);
            }
        }
    })();
    pendingByDevice.set(deviceId, { choice, promise: task, committed });
    return task;
}
