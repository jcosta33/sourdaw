/**
 * Shared Grinder neural parameter vocabulary crossed by both the Grinder
 * domain and the AudioEngine offline-render gates without importing Grinder
 * into AudioEngine.
 */
export const GRINDER_NEURAL_MODEL_MODE_KEY = 'neuralModelMode';
export const GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD = 0.5;

export const GRINDER_NEURAL_DIGEST_PARAM_KEYS = [
    'neuralCustomModelDigest0',
    'neuralCustomModelDigest1',
    'neuralCustomModelDigest2',
    'neuralCustomModelDigest3',
] as const;

export const GRINDER_NEURAL_LEGACY_SCALAR_PARAM_KEYS = [
    'neuralCustomTier',
    'neuralCustomInputDrive',
    'neuralCustomAsymmetry',
    'neuralCustomOutputTrim',
    'neuralCustomContourMix',
    'neuralCustomLstmBias',
] as const;
