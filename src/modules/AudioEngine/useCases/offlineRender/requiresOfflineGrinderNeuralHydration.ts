import {
    GRINDER_NEURAL_DIGEST_PARAM_KEYS,
    GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD,
    GRINDER_NEURAL_LEGACY_SCALAR_PARAM_KEYS,
    GRINDER_NEURAL_MODEL_MODE_KEY,
} from '#/utils/grinderNeuralParameterLaw';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

type OfflineGrinderDeviceLike = {
    type: string;
    parameterValues: Readonly<Record<string, unknown>>;
};

function carriesAnyDigestWord(values: Readonly<Record<string, unknown>>): boolean {
    return GRINDER_NEURAL_DIGEST_PARAM_KEYS.some((key) => values[key] !== undefined);
}

function carriesLegacyImportedProfileScalars(values: Readonly<Record<string, unknown>>): boolean {
    return GRINDER_NEURAL_LEGACY_SCALAR_PARAM_KEYS.every((key) => {
        const value = values[key];
        return typeof value === 'number' && Number.isFinite(value);
    });
}

/**
 * True when an offline Grinder record is actively configured in imported `.nam`
 * mode (`neuralModelMode > 0.5`) and carries either any persisted digest word
 * (`neuralCustomModelDigest0..3`) or a legacy scalar-only imported profile.
 *
 * Gating on `neuralModelMode > 0.5` first ensures a Grinder reverted to
 * built-in mode (which retains stale additive `neuralCustomModelDigest0..3`
 * keys) stays eligible for native offline rendering. Shared by
 * `captureOfflineRenderInput` and `selectOfflineRenderEngine` so both agree
 * that active imported captures bypass synchronous native projection and render
 * through Web Audio where `prepareOfflineGrinder` restores the neural library
 * asynchronously (#3774).
 */
export function requiresOfflineGrinderNeuralHydration(device: OfflineGrinderDeviceLike): boolean {
    if (device.type.toLowerCase() !== DEVICE_TYPE_IDS.grinder) {
        return false;
    }
    const mode = device.parameterValues[GRINDER_NEURAL_MODEL_MODE_KEY];
    if (typeof mode !== 'number' || !(mode > GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD)) {
        return false;
    }
    return carriesAnyDigestWord(device.parameterValues) || carriesLegacyImportedProfileScalars(device.parameterValues);
}
