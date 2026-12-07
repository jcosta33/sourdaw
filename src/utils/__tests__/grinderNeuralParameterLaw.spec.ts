import { describe, expect, it } from 'vitest';

import {
    GRINDER_NEURAL_CUSTOM_TIER_KEY,
    GRINDER_NEURAL_MAX_CONV_LAYERS,
    GRINDER_NEURAL_TIER_INDEX,
    GRINDER_NEURAL_TIERS,
    projectGrinderNeuralProfileParameters,
} from '../grinderNeuralParameterLaw';

describe('projectGrinderNeuralProfileParameters', () => {
    it('defaults omitted preferredTier to 0 and maps all four supported tiers', () => {
        expect(projectGrinderNeuralProfileParameters({})).toEqual({
            [GRINDER_NEURAL_CUSTOM_TIER_KEY]: 0,
        });

        for (const tier of GRINDER_NEURAL_TIERS) {
            expect(projectGrinderNeuralProfileParameters({ preferredTier: tier })).toEqual({
                [GRINDER_NEURAL_CUSTOM_TIER_KEY]: GRINDER_NEURAL_TIER_INDEX[tier],
            });
        }
    });

    it('rejects unknown tier names and Object.prototype keys without inventing a tier', () => {
        expect(projectGrinderNeuralProfileParameters({ preferredTier: 'ultra' })).toEqual({});
        expect(projectGrinderNeuralProfileParameters({ preferredTier: 'toString' })).toEqual({});
        expect(projectGrinderNeuralProfileParameters({ preferredTier: '__proto__' })).toEqual({});
        expect(projectGrinderNeuralProfileParameters({ preferredTier: 'constructor' })).toEqual({});
    });

    it('drops non-finite scalars while keeping finite ones', () => {
        expect(
            projectGrinderNeuralProfileParameters({
                preferredTier: 'lite',
                inputDrive: Number.NaN,
                asymmetry: Number.POSITIVE_INFINITY,
                outputTrim: Number.NEGATIVE_INFINITY,
                contourMix: 0.45,
                recurrentBias: -0.1,
            })
        ).toEqual({
            neuralCustomTier: 1,
            neuralCustomContourMix: 0.45,
            neuralCustomLstmBias: -0.1,
        });
    });

    it('skips malformed or non-finite convWeight rows and caps layers at GRINDER_NEURAL_MAX_CONV_LAYERS', () => {
        const layers: unknown[] = [
            [0.1, 0.2, 0.3],
            [0.4, Number.NaN, 0.6],
            [0.7, 0.8],
            'not-a-layer',
            [1, 2, 3, 4],
            [0.5, Number.POSITIVE_INFINITY, -0.5],
            [0.6, 0.7, 0.8],
            [0.1, 0.1, 0.1],
            [0.2, 0.2, 0.2],
            [0.9, -0.9, 0],
            [1.1, 1.2, 1.3],
            [2.1, 2.2, 2.3],
        ];
        expect(layers.length).toBeGreaterThan(GRINDER_NEURAL_MAX_CONV_LAYERS);

        const projected = projectGrinderNeuralProfileParameters({
            preferredTier: 'standard',
            convWeights: layers,
        });

        expect(projected).toEqual({
            neuralCustomTier: 0,
            neuralCustomConvWeight0_0: 0.1,
            neuralCustomConvWeight0_1: 0.2,
            neuralCustomConvWeight0_2: 0.3,
            neuralCustomConvWeight6_0: 0.6,
            neuralCustomConvWeight6_1: 0.7,
            neuralCustomConvWeight6_2: 0.8,
            neuralCustomConvWeight7_0: 0.1,
            neuralCustomConvWeight7_1: 0.1,
            neuralCustomConvWeight7_2: 0.1,
            neuralCustomConvWeight8_0: 0.2,
            neuralCustomConvWeight8_1: 0.2,
            neuralCustomConvWeight8_2: 0.2,
            neuralCustomConvWeight9_0: 0.9,
            neuralCustomConvWeight9_1: -0.9,
            neuralCustomConvWeight9_2: 0,
        });
        expect(projected).not.toHaveProperty('neuralCustomConvWeight10_0');
        expect(projected).not.toHaveProperty('neuralCustomConvWeight11_0');
    });

    it.each([[null], [undefined], [[]], [[1, 2, 3]], ['imported'], [42], [true]])(
        'returns an empty record for non-object profile input %j',
        (profile) => {
            expect(projectGrinderNeuralProfileParameters(profile)).toEqual({});
        }
    );
});
