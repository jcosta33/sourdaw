import { applyDevicePatchState, captureDevicePatchCommitValidation } from '#/modules/Arrangement/useCases';
import { createHandler } from '#/utils/createHandler';
import { type HandlerExecutionResult } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type GlutenFactoryPresetAction } from '../events/glutenAppActions';
import {
    applyGlutenPresetMetadataToDeviceState,
    DEFAULT_PATCH,
    glutenPresetMetadataFromState,
} from '../models/GlutenPatch';
import { GLUTEN_PRESET_PARAMETER_ORDER } from '../models/GlutenPresetParameterOrder';
import { getGlutenFactoryPreset } from '../useCases/getGlutenFactoryPreset';
import { encodeGlutenPresetParameters } from '../useCases/glutenParamBridge/encodeGlutenPresetParameters';
import { syncGlutenPresetRuntime } from '../useCases/glutenParamBridge/syncGlutenPresetRuntime';
import { GLUTEN_PRESETS } from '../useCases/glutenPresets';
import { readGlutenFactoryPresetTarget } from '../useCases/readGlutenFactoryPresetTarget';

import {
    invertGlutenFactoryPresetAction,
    isGlutenFactoryPresetSessionEntry,
    validGlutenFactoryPresetCapture,
} from './glutenFactoryPresetCapture';

type Payload = GlutenFactoryPresetAction['payload'];
type Admission = NonNullable<ReturnType<typeof captureDevicePatchCommitValidation>>;
type GuardedOwner = NonNullable<ReturnType<typeof readGuardedOwner>>;
type PatchState = Parameters<typeof applyDevicePatchState>[0]['next'];
const admissions = new WeakMap<GlutenFactoryPresetAction, Admission>();

function readGuardedOwner({ deviceId, trackId, deviceIds }: Payload) {
    const owner = readGlutenFactoryPresetTarget(deviceId);
    return owner?.trackId === trackId && valuesEqual(owner.deviceIds, deviceIds) ? owner : null;
}

function matchesSource(payload: Payload): boolean {
    const owner = readGuardedOwner(payload);
    if (owner === null) {
        return false;
    }
    return ownerMatchesPayloadSource(owner, payload);
}

function committedPatchName(payload: Payload): string {
    if (payload.afterMetadata !== undefined) {
        return payload.afterMetadata.presetName ?? DEFAULT_PATCH.name;
    }
    const selected = getGlutenFactoryPreset(payload.presetId);
    if (selected && valuesEqual(encodeGlutenPresetParameters(selected.patch), payload.after)) {
        return selected.name;
    }
    // Bus Glue shares the initial patch's numbers. Only a selection identifies it.
    if (valuesEqual(encodeGlutenPresetParameters(DEFAULT_PATCH), payload.after)) {
        return DEFAULT_PATCH.name;
    }
    return (
        GLUTEN_PRESETS.find((preset) => valuesEqual(encodeGlutenPresetParameters(preset.patch), payload.after))?.name ??
        DEFAULT_PATCH.name
    );
}

function ownerMatchesPayloadSource(owner: GuardedOwner, payload: Payload): boolean {
    if (!valuesEqual(owner.state.parameterValues, payload.before)) {
        return false;
    }
    if (payload.beforeMetadata !== undefined) {
        return valuesEqual(glutenPresetMetadataFromState(owner.state.deviceState ?? undefined), payload.beforeMetadata);
    }
    return true;
}

function resolveNextDeviceState(
    deviceState: PatchState['deviceState'],
    afterMetadata: Payload['afterMetadata']
): { status: 'unsupported-version' } | { status: 'ok'; deviceState: PatchState['deviceState'] } {
    if (afterMetadata === undefined) {
        return { status: 'ok', deviceState };
    }
    return applyGlutenPresetMetadataToDeviceState(deviceState, afterMetadata);
}

function committedMetadataMatches(
    deviceState: PatchState['deviceState'],
    afterMetadata: Payload['afterMetadata']
): boolean {
    if (afterMetadata === undefined) {
        return true;
    }
    return valuesEqual(glutenPresetMetadataFromState(deviceState ?? undefined), afterMetadata);
}

function deliverCommittedRuntime(action: GlutenFactoryPresetAction, admission: Admission): void {
    const { payload } = action;
    const committed = readGuardedOwner(payload);
    if (!committed) {
        return;
    }
    if (
        !valuesEqual(committed.state.parameterValues, payload.after) ||
        !admission.matchesCommittedParameters(payload.after) ||
        !committedMetadataMatches(committed.state.deviceState, payload.afterMetadata)
    ) {
        return;
    }
    syncGlutenPresetRuntime(payload.trackId, payload.deviceId, payload.after, committedPatchName(payload));
}

function executePreset(action: GlutenFactoryPresetAction): HandlerExecutionResult {
    const admission = admissions.get(action);
    admissions.delete(action);
    const payload = action.payload;
    const owner = readGuardedOwner(payload);
    if (
        !admission ||
        !owner ||
        !validGlutenFactoryPresetCapture(payload) ||
        !ownerMatchesPayloadSource(owner, payload)
    ) {
        return { status: 'conflict' };
    }
    const nextChunk = resolveNextDeviceState(owner.state.deviceState, payload.afterMetadata);
    if (nextChunk.status === 'unsupported-version') {
        return { status: 'conflict' };
    }
    const proof = admission.start();
    if (!proof) {
        return { status: 'conflict' };
    }
    const next = { deviceState: nextChunk.deviceState, parameterValues: payload.after };
    let validationTransferred = false;
    try {
        if (
            !applyDevicePatchState({ deviceId: payload.deviceId, expected: owner.state, next }) ||
            !proof.captureWrittenState(next)
        ) {
            return { status: 'conflict' };
        }
        const sync = (): void => deliverCommittedRuntime(action, admission);
        validationTransferred = true;
        return { status: 'written', commitValidation: proof.validation, afterCommit: sync, afterAmbiguousCommit: sync };
    } finally {
        if (!validationTransferred) {
            proof.validation.release();
        }
    }
}

export const handleSetGlutenFactoryPreset = createHandler<'setGlutenFactoryPreset'>({
    validate: ({ payload }) => validGlutenFactoryPresetCapture(payload) && matchesSource(payload),
    describe: (action) => {
        admissions.delete(action);
        const { payload } = action;
        if (validGlutenFactoryPresetCapture(payload) && matchesSource(payload)) {
            const admission = captureDevicePatchCommitValidation({
                trackId: payload.trackId,
                deviceId: payload.deviceId,
                parameterIds: GLUTEN_PRESET_PARAMETER_ORDER,
                requireCurrentProjection: true,
            });
            if (admission) {
                admissions.set(action, admission);
            }
        }
        const preset = getGlutenFactoryPreset(payload.presetId);
        return {
            label: preset ? `Load ${preset.name}` : 'Load Gluten preset',
            inverseAction: invertGlutenFactoryPresetAction(action),
            redoAction: action,
        };
    },
    execute: executePreset,
    isNoop: ({ payload }) =>
        validGlutenFactoryPresetCapture(payload) &&
        valuesEqual(payload.before, payload.after) &&
        (payload.beforeMetadata === undefined || valuesEqual(payload.beforeMetadata, payload.afterMetadata)) &&
        matchesSource(payload),
    validateSessionActionArguments: validGlutenFactoryPresetCapture,
    validateSessionEntry: isGlutenFactoryPresetSessionEntry,
    batchExecution: 'singleton',
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    canReportConflict: true,
    undoable: true,
});
