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

const GRINDER_NEURAL_MAX_CONV_LAYERS = 10;

const GRINDER_NEURAL_TIER_INDEX: Readonly<Record<string, number>> = {
    standard: 0,
    lite: 1,
    nano: 2,
    recurrent: 3,
};

const GRINDER_NEURAL_PROFILE_SCALAR_FIELDS = [
    ['inputDrive', 'neuralCustomInputDrive'],
    ['asymmetry', 'neuralCustomAsymmetry'],
    ['outputTrim', 'neuralCustomOutputTrim'],
    ['contourMix', 'neuralCustomContourMix'],
    ['recurrentBias', 'neuralCustomLstmBias'],
] as const;

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
    return Array.isArray(value);
}

function addGrinderProfileConvWeights(convWeights: unknown, target: Record<string, number>): void {
    if (!isUnknownArray(convWeights)) {
        return;
    }
    const layerCount = Math.min(convWeights.length, GRINDER_NEURAL_MAX_CONV_LAYERS);
    for (let layer = 0; layer < layerCount; layer++) {
        const weights = convWeights[layer];
        if (!isUnknownArray(weights) || weights.length !== 3) {
            continue;
        }
        const [first, second, third] = weights;
        if (!isFiniteNumber(first) || !isFiniteNumber(second) || !isFiniteNumber(third)) {
            continue;
        }
        target[`neuralCustomConvWeight${layer}_0`] = first;
        target[`neuralCustomConvWeight${layer}_1`] = second;
        target[`neuralCustomConvWeight${layer}_2`] = third;
    }
}

/**
 * Project a structured imported Grinder profile onto the flat `neuralCustom*`
 * parameter map accepted by native `set-grinder-model` (`NeuralCapture`).
 */
export function projectGrinderNeuralProfileParameters(profile: unknown): Record<string, number> {
    if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) {
        return {};
    }
    const record = profile as Record<string, unknown>;
    const projected: Record<string, number> = {};
    const preferredTier = record.preferredTier;
    if (typeof preferredTier === 'string' && Object.hasOwn(GRINDER_NEURAL_TIER_INDEX, preferredTier)) {
        projected.neuralCustomTier = GRINDER_NEURAL_TIER_INDEX[preferredTier] ?? 0;
    } else if (preferredTier === undefined) {
        projected.neuralCustomTier = 0;
    }
    for (const [field, parameterName] of GRINDER_NEURAL_PROFILE_SCALAR_FIELDS) {
        const value = record[field];
        if (typeof value === 'number' && Number.isFinite(value)) {
            projected[parameterName] = value;
        }
    }
    addGrinderProfileConvWeights(record.convWeights, projected);
    return projected;
}
