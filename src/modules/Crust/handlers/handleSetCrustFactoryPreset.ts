import { getHeads } from '@automerge/automerge';

import { getCurrentAutomergeStorageMutationOwner } from '#/infra/store/storage/createAutomergeStorage';
import { applyDevicePatchState, captureDevicePatchCommitValidation } from '#/modules/Arrangement/useCases';
import { getCrdtDoc, readOwnedProjectPublications } from '#/modules/CrdtDocument/useCases';
import { createHandler } from '#/utils/createHandler';
import { type HandlerExecutionResult, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type CrustFactoryPresetAction, type CrustPresetAction } from '../events/crustAppActions';
import {
    applyCrustPresetMetadataToDeviceState,
    crustPresetMetadataFromState,
    DEFAULT_CRUST_PATCH,
    type CrustPatch,
} from '../models/CrustPatch';
import { CRUST_PRESET_PARAMETER_ORDER } from '../models/CrustPresetParameterOrder';
import { crustPresetPreviewAuthority } from '../useCases/createCrustParameterGesture';
import { encodeCrustPresetParameters } from '../useCases/crustParamBridge/encodeCrustPresetParameters';
import { syncCrustPresetRuntime } from '../useCases/crustParamBridge/syncCrustPresetRuntime';
import { CRUST_PRESETS, type CrustPreset, getCrustFactoryPreset } from '../useCases/crustPresets';
import { readCrustFactoryPresetTarget } from '../useCases/readCrustFactoryPresetTarget';

import {
    invertCrustFactoryPresetAction,
    isCrustFactoryPresetSessionEntry,
    validCrustFactoryPresetCapture,
} from './crustFactoryPresetCapture';
import { crustStreamingPresetHistory } from './crustStreamingPresetHistory';

type Payload = CrustFactoryPresetAction['payload'];
type Admission = NonNullable<ReturnType<typeof captureDevicePatchCommitValidation>>;
const admissions = new WeakMap<CrustPresetAction, Admission>();

function readGuardedOwner({ deviceId, trackId, trackObjectId, deviceObjectId, deviceIds }: Payload) {
    const owner = readCrustFactoryPresetTarget(deviceId);
    return owner?.trackId === trackId &&
        owner.trackObjectId === trackObjectId &&
        owner.deviceObjectId === deviceObjectId &&
        valuesEqual(owner.deviceIds, deviceIds)
        ? owner
        : null;
}

function matchesSource(payload: Payload): boolean {
    const owner = readGuardedOwner(payload);
    if (owner === null || !valuesEqual(owner.state.parameterValues, payload.before)) {
        return false;
    }
    if (payload.beforeMetadata !== undefined) {
        return valuesEqual(crustPresetMetadataFromState(owner.state.deviceState ?? undefined), payload.beforeMetadata);
    }
    return true;
}

function stagePresetProjection(
    action: CrustPresetAction,
    payload: Payload,
    admission: Admission,
    mutationOwner: object
) {
    const matchesWrittenProjection = (): boolean => {
        const owner = readGuardedOwner(payload);
        if (!owner || !valuesEqual(owner.state.parameterValues, payload.after)) {
            return false;
        }
        if (payload.afterMetadata !== undefined) {
            return valuesEqual(
                crustPresetMetadataFromState(owner.state.deviceState ?? undefined),
                payload.afterMetadata
            );
        }
        return true;
    };
    const rootPublications = () =>
        readOwnedProjectPublications(mutationOwner).filter((publication) => publication.docId === 'root');
    crustPresetPreviewAuthority.stage(action, payload.deviceId, () => {
        if (!matchesWrittenProjection()) {
            return false;
        }
        if (getCurrentAutomergeStorageMutationOwner() === mutationOwner && admission.isCurrent()) {
            return true;
        }
        // Repository listeners run outside the publisher's storage scope.
        const root = getCrdtDoc('root');
        if (!root || !admission.matchesCommittedParameters(payload.after)) {
            return false;
        }
        const heads = getHeads(root);
        return rootPublications().some(
            (publication) =>
                publication.heads.length === heads.length && heads.every((head) => publication.heads.includes(head))
        );
    });
    return (): boolean =>
        rootPublications().length > 0 &&
        admission.matchesCommittedParameters(payload.after) &&
        matchesWrittenProjection();
}

function committedPresetMetadata(payload: Payload): Pick<CrustPatch, 'name' | 'streamingPreset'> {
    if (payload.afterMetadata !== undefined) {
        return {
            name: payload.afterMetadata.presetName ?? DEFAULT_CRUST_PATCH.name,
            streamingPreset: payload.afterMetadata.streamingPreset ?? DEFAULT_CRUST_PATCH.streamingPreset,
        };
    }
    const selected = getCrustFactoryPreset(payload.presetId);
    const matches = (preset: CrustPreset): boolean =>
        valuesEqual(encodeCrustPresetParameters(preset.patch), payload.after);
    return (selected && matches(selected) ? selected : CRUST_PRESETS.find(matches))?.patch ?? DEFAULT_CRUST_PATCH;
}

function ownerMatchesPayloadSource(owner: NonNullable<ReturnType<typeof readGuardedOwner>>, payload: Payload): boolean {
    if (!valuesEqual(owner.state.parameterValues, payload.before)) {
        return false;
    }
    if (payload.beforeMetadata !== undefined) {
        return valuesEqual(crustPresetMetadataFromState(owner.state.deviceState ?? undefined), payload.beforeMetadata);
    }
    return true;
}

function resolveNextDeviceState(
    deviceState: NonNullable<ReturnType<typeof readGuardedOwner>>['state']['deviceState'],
    afterMetadata: Payload['afterMetadata']
) {
    if (afterMetadata === undefined) {
        return { status: 'ok' as const, deviceState };
    }
    return applyCrustPresetMetadataToDeviceState(deviceState, afterMetadata);
}

function executePreset(action: CrustPresetAction, context?: HandlerValidationContext): HandlerExecutionResult {
    if ('kind' in action.payload) {
        return crustStreamingPresetHistory.execute(action.payload, context);
    }
    const admission = admissions.get(action);
    admissions.delete(action);
    const payload = action.payload;
    const owner = readGuardedOwner(payload);
    const mutationOwner = getCurrentAutomergeStorageMutationOwner();
    if (
        !admission ||
        !owner ||
        !mutationOwner ||
        !validCrustFactoryPresetCapture(payload) ||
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
        const isCurrent = stagePresetProjection(action, payload, admission, mutationOwner);
        if (
            !applyDevicePatchState({ deviceId: payload.deviceId, expected: owner.state, next }) ||
            !proof.captureWrittenState(next)
        ) {
            return { status: 'conflict' };
        }
        const sync = (): void => {
            crustPresetPreviewAuthority.release(action);
            syncCrustPresetRuntime({
                trackId: payload.trackId,
                deviceId: payload.deviceId,
                parameters: payload.after,
                metadata: committedPresetMetadata(payload),
                isCurrent,
            });
        };
        validationTransferred = true;
        return { status: 'written', commitValidation: proof.validation, afterCommit: sync, afterAmbiguousCommit: sync };
    } finally {
        if (!validationTransferred) {
            crustPresetPreviewAuthority.release(action);
            proof.validation.release();
        }
    }
}

export const handleSetCrustFactoryPreset = createHandler<'setCrustFactoryPreset'>({
    validate: ({ payload }) => {
        if ('kind' in payload) {
            return crustStreamingPresetHistory.validate(payload);
        }
        return validCrustFactoryPresetCapture(payload) && matchesSource(payload);
    },
    describe: (action) => {
        if ('kind' in action.payload) {
            return crustStreamingPresetHistory.describe(action.payload);
        }
        admissions.delete(action);
        const { payload } = action;
        if (validCrustFactoryPresetCapture(payload) && matchesSource(payload)) {
            const admission = captureDevicePatchCommitValidation({
                trackId: payload.trackId,
                deviceId: payload.deviceId,
                parameterIds: CRUST_PRESET_PARAMETER_ORDER,
                requireCurrentProjection: true,
            });
            if (admission) {
                admissions.set(action, admission);
            }
        }
        const preset = getCrustFactoryPreset(payload.presetId);
        return {
            label: preset ? `Load ${preset.name}` : 'Load Crust preset',
            inverseAction: invertCrustFactoryPresetAction({ type: action.type, payload }),
            redoAction: action,
        };
    },
    execute: executePreset,
    prepareAbort: (action) => {
        if ('kind' in action.payload) {
            return crustStreamingPresetHistory.prepareAbort(action.payload);
        }
        return () => crustPresetPreviewAuthority.release(action);
    },
    isNoop: ({ payload }) => {
        if ('kind' in payload) {
            return crustStreamingPresetHistory.isNoop(payload);
        }
        return (
            validCrustFactoryPresetCapture(payload) &&
            valuesEqual(payload.before, payload.after) &&
            (payload.beforeMetadata === undefined || valuesEqual(payload.beforeMetadata, payload.afterMetadata)) &&
            matchesSource(payload)
        );
    },
    validateSessionActionArguments: (payload) =>
        validCrustFactoryPresetCapture(payload) || crustStreamingPresetHistory.validCapture(payload),
    validateSessionEntry: (entry) =>
        isCrustFactoryPresetSessionEntry(entry) || crustStreamingPresetHistory.validateSessionEntry(entry),
    batchExecution: 'singleton',
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    canReportConflict: true,
    undoable: true,
});
