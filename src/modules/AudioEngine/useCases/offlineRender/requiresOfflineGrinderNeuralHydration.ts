import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

const DIGEST_PARAM_KEYS = [
    'neuralCustomModelDigest0',
    'neuralCustomModelDigest1',
    'neuralCustomModelDigest2',
    'neuralCustomModelDigest3',
] as const;

const LEGACY_IMPORTED_SCALAR_KEYS = [
    'neuralCustomTier',
    'neuralCustomInputDrive',
    'neuralCustomAsymmetry',
    'neuralCustomOutputTrim',
    'neuralCustomContourMix',
    'neuralCustomLstmBias',
] as const;

type OfflineGrinderDeviceLike = {
    type: string;
    parameterValues: Readonly<Record<string, unknown>>;
};

function carriesAnyDigestWord(values: Readonly<Record<string, unknown>>): boolean {
    return DIGEST_PARAM_KEYS.some((key) => values[key] !== undefined);
}

function carriesLegacyImportedProfileScalars(values: Readonly<Record<string, unknown>>): boolean {
    if (typeof values.neuralModelMode !== 'number' || values.neuralModelMode <= 0.5) {
        return false;
    }
    return LEGACY_IMPORTED_SCALAR_KEYS.every((key) => {
        const value = values[key];
        return typeof value === 'number' && Number.isFinite(value);
    });
}

/**
 * True when an offline Grinder record represents an imported `.nam` capture
 * (either via any persisted digest word `neuralCustomModelDigest0..3` or a
 * legacy scalar-only imported profile under `neuralModelMode > 0.5`).
 *
 * Shared by `captureOfflineRenderInput` and `selectOfflineRenderEngine` so
 * both agree that these devices bypass synchronous native projection and render
 * through Web Audio where `prepareOfflineGrinder` restores the neural library
 * asynchronously (#3774).
 */
export function requiresOfflineGrinderNeuralHydration(device: OfflineGrinderDeviceLike): boolean {
    if (device.type.toLowerCase() !== DEVICE_TYPE_IDS.grinder) {
        return false;
    }
    return carriesAnyDigestWord(device.parameterValues) || carriesLegacyImportedProfileScalars(device.parameterValues);
}
