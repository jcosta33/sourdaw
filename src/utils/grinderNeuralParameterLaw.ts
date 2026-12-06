/**
 * Shared Grinder neural parameter vocabulary crossed by both the Grinder
 * domain and the AudioEngine offline-render gates without importing Grinder
 * into AudioEngine.
 */
export const GRINDER_NEURAL_MODEL_MODE_KEY = 'neuralModelMode';
export const GRINDER_NEURAL_MODEL_SLOT_KEY = 'neuralModelSlot';
export const GRINDER_NEURAL_CUSTOM_PARAM_PREFIX = 'neuralCustom';
export const GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD = 0.5;

export const GRINDER_NEURAL_DIGEST_PARAM_KEYS = [
    'neuralCustomModelDigest0',
    'neuralCustomModelDigest1',
    'neuralCustomModelDigest2',
    'neuralCustomModelDigest3',
] as const;

/**
 * Explicit cleared-digest sentinel written across all four digest words when a
 * model-less imported profile supersedes a digested capture over the additive
 * `persistDeviceParam` path. Every valid 16-bit digest word lies in `0..0xffff`,
 * so `-1` across all four keys is disjoint from valid digests and from partial
 * single-word corruption.
 */
export const GRINDER_NEURAL_CLEARED_DIGEST_WORD = -1;

export function carriesGrinderNeuralDigestWords(values: Readonly<Record<string, unknown>>): boolean {
    const hasAnyWord = GRINDER_NEURAL_DIGEST_PARAM_KEYS.some((key) => values[key] !== undefined);
    if (!hasAnyWord) {
        return false;
    }
    const allCleared = GRINDER_NEURAL_DIGEST_PARAM_KEYS.every(
        (key) => values[key] === GRINDER_NEURAL_CLEARED_DIGEST_WORD
    );
    return !allCleared;
}

export function isGrinderParameterAllowedForNeuralSource(
    parameterName: string,
    parameterValues: Readonly<Record<string, unknown>>
): boolean {
    const mode = parameterValues[GRINDER_NEURAL_MODEL_MODE_KEY];
    const importedIsLive = typeof mode === 'number' && mode > GRINDER_NEURAL_IMPORTED_MODE_THRESHOLD;
    if (importedIsLive) {
        return parameterName !== GRINDER_NEURAL_MODEL_SLOT_KEY;
    }
    return !parameterName.startsWith(GRINDER_NEURAL_CUSTOM_PARAM_PREFIX);
}

export const GRINDER_NEURAL_LEGACY_SCALAR_PARAM_KEYS = [
    'neuralCustomTier',
    'neuralCustomInputDrive',
    'neuralCustomAsymmetry',
    'neuralCustomOutputTrim',
    'neuralCustomContourMix',
    'neuralCustomLstmBias',
] as const;
