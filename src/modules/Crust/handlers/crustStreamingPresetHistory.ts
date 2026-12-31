import { getObjectId } from '@automerge/automerge';

import { getCurrentAutomergeStorageMutationOwner } from '#/infra/store/storage/createAutomergeStorage';
import {
    applyDevicePatchState,
    captureDevicePatchCommitValidation,
    clampDeviceParameterValue,
} from '#/modules/Arrangement/useCases';
import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { getCrdtDoc, readOwnedProjectPublications } from '#/modules/CrdtDocument/useCases';
import {
    type HandlerExecutionResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type CrustStreamingPresetAction } from '../events/crustAppActions';
import { DEFAULT_CRUST_PATCH, isCrustStreamingPreset } from '../models/CrustPatch';
import { getCrustStreamingPresetCeiling, STREAMING_PRESETS } from '../models/CrustStreamingPresets';
import { setCrustParam } from '../stores/crustStore';
import { crustPresetPreviewAuthority } from '../useCases/createCrustParameterGesture';
import { paramBatcher } from '../useCases/crustParamBridge/helpers';
import { readCrustFactoryPresetTarget } from '../useCases/readCrustFactoryPresetTarget';

type Payload = CrustStreamingPresetAction['payload'];
type State = Payload['before'];
type Admission = NonNullable<ReturnType<typeof captureDevicePatchCommitValidation>>;
const admissions = new WeakMap<Payload, Admission>();
const stateKeys = ['streamingPreset'];

function validState(value: unknown): value is State {
    return (
        isRecord(value) &&
        Object.keys(value).length === 2 &&
        Object.hasOwn(value, 'ceiling') &&
        Object.hasOwn(value, 'streamingPreset') &&
        (value.ceiling === null ||
            (typeof value.ceiling === 'number' &&
                Number.isFinite(value.ceiling) &&
                clampDeviceParameterValue({ deviceType: 'crust', paramId: 'ceiling', value: value.ceiling }) ===
                    value.ceiling)) &&
        (value.streamingPreset === null || isCrustStreamingPreset(value.streamingPreset))
    );
}

function matchesSelection(targetId: Payload['targetId'], before: State, after: State): boolean {
    return (
        after.streamingPreset === targetId && after.ceiling === getCrustStreamingPresetCeiling(targetId, before.ceiling)
    );
}

function validIdentity(payload: Record<string, unknown>): boolean {
    for (const key of ['deviceId', 'trackId', 'trackObjectId', 'deviceObjectId']) {
        const value = payload[key];
        if (typeof value !== 'string' || value.trim().length === 0) {
            return false;
        }
    }
    const ids = payload.deviceIds;
    if (
        !Array.isArray(ids) ||
        !ids.every((id) => typeof id === 'string' && id.trim().length > 0) ||
        new Set(ids).size !== ids.length ||
        !ids.includes(payload.deviceId)
    ) {
        return false;
    }
    return true;
}

function validCapture(payload: unknown): payload is Payload {
    if (!isRecord(payload) || Object.keys(payload).length !== 9 || payload.kind !== 'streaming') {
        return false;
    }
    if (!validIdentity(payload)) {
        return false;
    }
    return (
        isCrustStreamingPreset(payload.targetId) &&
        validState(payload.before) &&
        validState(payload.after) &&
        (matchesSelection(payload.targetId, payload.before, payload.after) ||
            matchesSelection(payload.targetId, payload.after, payload.before))
    );
}

function readOwner(payload: Payload) {
    const owner = readCrustFactoryPresetTarget(payload.deviceId);
    if (
        !owner ||
        owner.trackId !== payload.trackId ||
        owner.trackObjectId !== payload.trackObjectId ||
        owner.deviceObjectId !== payload.deviceObjectId ||
        !valuesEqual(owner.deviceIds, payload.deviceIds) ||
        (owner.state.deviceState !== null && owner.state.deviceState.version !== 1)
    ) {
        return null;
    }
    return owner;
}

function matchesState(payload: Payload, expected: State): boolean {
    const owner = readOwner(payload);
    if (!owner || owner.state.parameterValues.ceiling !== expected.ceiling) {
        return false;
    }
    const data = owner.state.deviceState?.data;
    if (expected.streamingPreset === null) {
        return !data || !Object.hasOwn(data, 'streamingPreset');
    }
    return data?.streamingPreset === expected.streamingPreset;
}

function supportedDocument(document: Readonly<Record<string, unknown>> | undefined, payload: Payload): boolean {
    if (!document || !isRecord(document.tracks) || !Array.isArray(document.tracks.tracks)) {
        return false;
    }
    const track: unknown = document.tracks.tracks.find((row: unknown) => isRecord(row) && row.id === payload.trackId);
    if (!isRecord(track) || getObjectId(track) !== payload.trackObjectId || !Array.isArray(track.devices)) {
        return false;
    }
    const device: unknown = track.devices.find((row: unknown) => isRecord(row) && row.id === payload.deviceId);
    if (!isRecord(device) || getObjectId(device) !== payload.deviceObjectId) {
        return false;
    }
    return (
        !Object.hasOwn(device, 'deviceState') ||
        (isRecord(device.deviceState) && device.deviceState.version === 1 && isRecord(device.deviceState.data))
    );
}

function inverse(payload: Payload): CrustStreamingPresetAction {
    return { type: 'setCrustFactoryPreset', payload: { ...payload, before: payload.after, after: payload.before } };
}

function syncCommittedTarget(
    payload: Payload,
    admission: Admission,
    mutationOwner: object,
    runtimeAuthority: {
        runtime: HandlerValidationContext['deviceParameterRuntimeAuthority'];
        isCurrent: () => boolean;
    }
): void {
    const { runtime, isCurrent: runtimeCurrent } = runtimeAuthority;
    const next = { parameterValues: { ceiling: payload.after.ceiling } };
    crustPresetPreviewAuthority.release(payload);
    if (
        !readOwnedProjectPublications(mutationOwner).some((publication) => publication.docId === 'root') ||
        !admission.matchesCommittedParameters(next.parameterValues) ||
        !matchesState(payload, payload.after)
    ) {
        return;
    }
    setCrustParam(
        payload.deviceId,
        'streamingPreset',
        payload.after.streamingPreset ?? DEFAULT_CRUST_PATCH.streamingPreset
    );
    if (payload.before.ceiling !== payload.after.ceiling) {
        setCrustParam(payload.deviceId, 'ceiling', payload.after.ceiling ?? DEFAULT_CRUST_PATCH.ceiling);
        paramBatcher.cancel(`${payload.deviceId}:ceiling`);
        if (runtimeCurrent()) {
            const runtimeOwner: [] | [symbol] = runtime ? [runtime.owner] : [];
            updateDeviceParam(
                payload.trackId,
                payload.deviceId,
                'ceiling',
                payload.after.ceiling ?? DEFAULT_CRUST_PATCH.ceiling,
                ...runtimeOwner
            );
        }
    }
}

function isRuntimeCurrent(
    runtime: HandlerValidationContext['deviceParameterRuntimeAuthority'],
    payload: Payload
): boolean {
    if (!runtime) {
        return true;
    }
    return (
        runtime.trackId === payload.trackId &&
        runtime.deviceId === payload.deviceId &&
        runtime.paramId === 'ceiling' &&
        runtime.isCurrent()
    );
}

function patchState(value: State) {
    return {
        parameterValues: { ceiling: value.ceiling },
        deviceState:
            value.streamingPreset === null ? null : { version: 1, data: { streamingPreset: value.streamingPreset } },
    };
}

function execute(payload: Payload, context?: HandlerValidationContext): HandlerExecutionResult {
    const runtime = context?.deviceParameterRuntimeAuthority;
    const runtimeCurrent = () => isRuntimeCurrent(runtime, payload);
    const admission = admissions.get(payload);
    admissions.delete(payload);
    const owner = readOwner(payload);
    const mutationOwner = getCurrentAutomergeStorageMutationOwner();
    if (
        !admission ||
        !owner ||
        !mutationOwner ||
        !validCapture(payload) ||
        !matchesState(payload, payload.before) ||
        !runtimeCurrent()
    ) {
        return { status: 'conflict' };
    }
    const proof = admission.start();
    if (!proof) {
        return { status: 'conflict' };
    }
    const next = patchState(payload.after);
    const versionFailure = (document: Readonly<Record<string, unknown>> | undefined) => {
        if (!runtimeCurrent()) {
            return 'Crust loudness target runtime changed';
        }
        return supportedDocument(document, payload) ? null : 'Crust loudness target version or owner changed';
    };
    let transferred = false;
    try {
        crustPresetPreviewAuthority.stage(payload, payload.deviceId, () => matchesState(payload, payload.after));
        if (
            !applyDevicePatchState({
                deviceId: payload.deviceId,
                expected: patchState(payload.before),
                next,
                deviceStateDataKeys: stateKeys,
            }) ||
            !proof.captureWrittenState(next)
        ) {
            return { status: 'conflict' };
        }
        const sync = () =>
            syncCommittedTarget(payload, admission, mutationOwner, { runtime, isCurrent: runtimeCurrent });
        const validation = proof.validation;
        transferred = true;
        return {
            status: 'written',
            commitValidation: {
                ...validation,
                beforeCommit: () => validation.beforeCommit() ?? versionFailure(getCrdtDoc('root')),
                beforeMutation: (document) => validation.beforeMutation?.(document) ?? versionFailure(document),
                validateDocument: (document) => validation.validateDocument(document) ?? versionFailure(document),
            },
            afterCommit: sync,
            afterAmbiguousCommit: sync,
        };
    } finally {
        if (!transferred) {
            crustPresetPreviewAuthority.release(payload);
            proof.validation.release();
        }
    }
}

export const crustStreamingPresetHistory = {
    validCapture,
    validate: (payload: Payload) => validCapture(payload) && matchesState(payload, payload.before),
    describe(payload: Payload) {
        admissions.delete(payload);
        if (validCapture(payload) && matchesState(payload, payload.before)) {
            const admission = captureDevicePatchCommitValidation({
                trackId: payload.trackId,
                deviceId: payload.deviceId,
                parameterIds: ['ceiling'],
                deviceStateDataKeys: stateKeys,
                requireCurrentProjection: true,
            });
            if (admission) {
                admissions.set(payload, admission);
            }
        }
        const target = STREAMING_PRESETS.find((candidate) => candidate.id === payload.targetId);
        const redoAction: CrustStreamingPresetAction = { type: 'setCrustFactoryPreset', payload };
        return {
            label: `Set Crust target ${target?.label ?? payload.targetId}`,
            inverseAction: inverse(payload),
            redoAction,
        };
    },
    execute,
    prepareAbort: (payload: Payload) => () => crustPresetPreviewAuthority.release(payload),
    isNoop: (payload: Payload) =>
        validCapture(payload) && valuesEqual(payload.before, payload.after) && matchesState(payload, payload.before),
    validateSessionEntry(entry: HandlerSessionActionEntry): boolean {
        const { action, inverseAction, redoAction } = entry;
        if (action.type !== 'setCrustFactoryPreset' || !validCapture(action.payload)) {
            return false;
        }
        const payload = action.payload;
        return (
            matchesSelection(payload.targetId, payload.before, payload.after) &&
            !valuesEqual(payload.before, payload.after) &&
            valuesEqual(inverseAction, inverse(payload)) &&
            valuesEqual(redoAction, action)
        );
    },
};
