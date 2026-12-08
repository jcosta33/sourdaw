import { describe, expect, it } from 'vitest';

import {
    GRINDER_NEURAL_CUSTOM_TIER_KEY,
    GRINDER_NEURAL_MAX_CONV_LAYERS,
    projectGrinderNeuralProfileParameters,
} from '../grinderNeuralParameterLaw';

describe('projectGrinderNeuralProfileParameters', () => {
    it('defaults omitted preferredTier to 0 and maps all four supported tiers to their literal indices', () => {
        expect(projectGrinderNeuralProfileParameters({})).toEqual({
            [GRINDER_NEURAL_CUSTOM_TIER_KEY]: 0,
        });

        const expectedTiers: ReadonlyArray<readonly [string, number]> = [
            ['standard', 0],
            ['lite', 1],
            ['nano', 2],
            ['recurrent', 3],
        ];
        for (const [tier, expectedIndex] of expectedTiers) {
            expect(projectGrinderNeuralProfileParameters({ preferredTier: tier })).toEqual({
                neuralCustomTier: expectedIndex,
            });
        }
    });

    it('projects all five finite profile scalars onto their literal neuralCustom* parameter names', () => {
        expect(
            projectGrinderNeuralProfileParameters({
                preferredTier: 'nano',
                inputDrive: 2.25,
                asymmetry: -0.35,
                outputTrim: 0.85,
                contourMix: 0.6,
                recurrentBias: 0.12,
            })
        ).toEqual({
            neuralCustomTier: 2,
            neuralCustomInputDrive: 2.25,
            neuralCustomAsymmetry: -0.35,
            neuralCustomOutputTrim: 0.85,
            neuralCustomContourMix: 0.6,
            neuralCustomLstmBias: 0.12,
        });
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
            [Number.NaN, 0.5, 0.6],
            [0.4, Number.NaN, 0.6],
            [0.4, 0.5, Number.POSITIVE_INFINITY],
            [0.7, 0.8],
            'not-a-layer',
            [1, 2, 3, 4],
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
        expect(projected).not.toHaveProperty('neuralCustomConvWeight1_0');
        expect(projected).not.toHaveProperty('neuralCustomConvWeight2_0');
        expect(projected).not.toHaveProperty('neuralCustomConvWeight3_0');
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
