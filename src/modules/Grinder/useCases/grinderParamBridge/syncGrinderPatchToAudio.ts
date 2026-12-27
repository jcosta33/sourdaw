import { type resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { type DeviceRef } from '#/utils/createFindDeviceRef';
import {
    GRINDER_NEURAL_CLEARED_DIGEST_WORD,
    GRINDER_NEURAL_DIGEST_PARAM_KEYS,
    GRINDER_NEURAL_MODEL_MODE_KEY,
} from '#/utils/grinderNeuralParameterLaw';

import { grinderNeuralModelDigest } from '../../models/GrinderNeuralProfileParams';
import { type GrinderPatch } from '../../models/GrinderPatch';
import { grinderNeuralHydration } from '../grinderNeuralHydrationState';

import { encodeGrinderPatchCommands } from './encodeGrinderPatchCommands';
import { type GrinderNeuralAudioPatch, paramBatcher } from './helpers';
import { rectifierHeavyInstallations } from './rectifierHeavyInstallationState';

type SyncGrinderPatchToAudioInput = {
    patch: GrinderPatch;
    ref: DeviceRef;
    persist_device_param: (device_id: string, key: string, value: number) => void;
    update_device_param: (track_id: string, device_id: string, key: string, value: number) => void;
    update_device_patch: (track_id: string, device_id: string, patch: Record<string, unknown>) => void;
    resolve_eligible_device_write_target: typeof resolveEligibleDeviceWriteTarget;
};

function sendNumericParamToDevice(
    input: Pick<SyncGrinderPatchToAudioInput, 'persist_device_param' | 'ref' | 'update_device_param'>,
    key: string,
    value: number
): void {
    // A patch load or snapshot recall is a wholesale write: drop this device's
    // queued drag frame for the key so it cannot fire after the push and
    // overwrite the loaded value. Per-key cancel keeps drags pending on other
    // devices and other keys still flushing.
    paramBatcher.cancel(`${input.ref.deviceId}:${key}`);
    input.update_device_param(input.ref.trackId, input.ref.deviceId, key, value);
    input.persist_device_param(input.ref.deviceId, key, value);
}

function resolveCanonicalImportedDigest(profile: GrinderNeuralAudioPatch['profile']): string | null {
    if (!profile) {
        return null;
    }
    if (profile.modelDigest) {
        return profile.modelDigest;
    }
    return profile.model ? grinderNeuralModelDigest(profile.model) : null;
}

function normalizeImportedNeuralPatch(patch: GrinderNeuralAudioPatch): {
    digest: string | null;
    outgoingPatch: GrinderNeuralAudioPatch;
} {
    if (patch.neuralModelMode !== 'imported' || !patch.modelJson) {
        return { digest: null, outgoingPatch: patch };
    }
    const digest = resolveCanonicalImportedDigest(patch.profile);
    if (!digest || !patch.profile || patch.profile.modelDigest === digest) {
        return { digest, outgoingPatch: patch };
    }
    return {
        digest,
        outgoingPatch: { ...patch, profile: { ...patch.profile, modelDigest: digest } },
    };
}

function needsPersistedDigestClear(patch: GrinderPatch): boolean {
    if (patch.neuralModelSource !== 'imported' || !patch.neuralModelProfile) {
        return false;
    }
    return !patch.neuralModelProfile.modelDigest && !patch.neuralModelProfile.model;
}

function clearPersistedDigestWords(input: Pick<SyncGrinderPatchToAudioInput, 'persist_device_param' | 'ref'>): void {
    for (const key of GRINDER_NEURAL_DIGEST_PARAM_KEYS) {
        input.persist_device_param(input.ref.deviceId, key, GRINDER_NEURAL_CLEARED_DIGEST_WORD);
    }
}

export function syncGrinderPatchToAudio(input: SyncGrinderPatchToAudioInput): void {
    const target = input.resolve_eligible_device_write_target(input.ref.deviceId);
    if (target.status !== 'eligible' || target.trackId !== input.ref.trackId) {
        return;
    }

    const shouldClearPersistedDigest = needsPersistedDigestClear(input.patch);
    for (const command of encodeGrinderPatchCommands(input.patch)) {
        if (command.kind === 'parameter') {
            if (shouldClearPersistedDigest && command.key === GRINDER_NEURAL_MODEL_MODE_KEY) {
                clearPersistedDigestWords(input);
            }
            sendNumericParamToDevice(input, command.key, command.value);
        } else {
            const isImportedMode = command.patch.neuralModelMode === 'imported';
            const { digest, outgoingPatch } = normalizeImportedNeuralPatch(command.patch);
            const preserveDualUnload =
                isImportedMode && !outgoingPatch.modelJson && typeof outgoingPatch.profile?.modelDigest === 'string';
            rectifierHeavyInstallations.delete(input.ref.deviceId);
            grinderNeuralHydration.recordExplicitSync(input.ref.deviceId, digest, {
                importedActive: isImportedMode,
                preserveDualUnload,
            });
            input.update_device_patch(input.ref.trackId, input.ref.deviceId, outgoingPatch);
        }
    }
}
