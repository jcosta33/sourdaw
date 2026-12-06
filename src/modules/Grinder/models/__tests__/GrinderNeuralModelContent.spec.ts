import { describe, expect, it } from 'vitest';

import { parseGrinderNamFile } from '../../services/parseGrinderNamFile';
import { resolveGrinderImportedNeuralPatch } from '../GrinderNeuralModelContent';
import { grinderNeuralProfileParams } from '../GrinderNeuralProfileParams';

const MODEL_A_DOCUMENT = {
    architecture: 'Linear',
    version: '0.5.4',
    sample_rate: 48_000,
    config: { receptive_field: 2, bias: false },
    weights: [0.25, -0.5],
};

const MODEL_B_DOCUMENT = {
    architecture: 'Linear',
    version: '0.5.4',
    sample_rate: 48_000,
    config: { receptive_field: 2, bias: false },
    weights: [0.75, 0.125],
};

function makeImportedEntry(name: string, document: typeof MODEL_A_DOCUMENT) {
    return parseGrinderNamFile({ file_name: `${name}.nam`, file_text: JSON.stringify(document) });
}

function makeScalarOnlyParams(entry: ReturnType<typeof makeImportedEntry>): Record<string, number> {
    const entries = grinderNeuralProfileParams({ ...entry.profile, modelDigest: null });
    return {
        neuralEnabled: 1,
        engineMode: 1,
        neuralModelMode: 1,
        ...Object.fromEntries(entries),
    };
}

describe('resolveGrinderImportedNeuralPatch', () => {
    it.each([
        ['partial digest words', { neuralCustomModelDigest0: 0xdead }],
        [
            'out-of-range digest word',
            {
                neuralCustomModelDigest0: 0x0102,
                neuralCustomModelDigest1: -1,
                neuralCustomModelDigest2: 0x0506,
                neuralCustomModelDigest3: 0x0708,
            },
        ],
        [
            'non-integer digest word',
            {
                neuralCustomModelDigest0: 0x0102,
                neuralCustomModelDigest1: 1.5,
                neuralCustomModelDigest2: 0x0506,
                neuralCustomModelDigest3: 0x0708,
            },
        ],
        [
            'NaN digest word',
            {
                neuralCustomModelDigest0: 0x0102,
                neuralCustomModelDigest1: Number.NaN,
                neuralCustomModelDigest2: 0x0506,
                neuralCustomModelDigest3: 0x0708,
            },
        ],
    ])(
        'returns unavailable instead of falling back to scalar match when %s accompany matching scalars',
        (_label, badDigest) => {
            const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
            const parameterValues = {
                ...makeScalarOnlyParams(entryA),
                ...badDigest,
            };

            const result = resolveGrinderImportedNeuralPatch(parameterValues, [entryA]);

            expect(result).toEqual({
                status: 'unavailable',
                reason: 'Imported Grinder NAM content is unavailable in the neural library',
            });
        }
    );

    it('returns ambiguous when two distinct library entries share identical legacy scalar profiles', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const sameScalarB = {
            ...entryB,
            profile: {
                ...entryA.profile,
                model: entryB.profile.model,
                modelDigest: entryB.profile.modelDigest,
            },
        };
        const legacyParams = makeScalarOnlyParams(entryA);

        const result = resolveGrinderImportedNeuralPatch(legacyParams, [entryA, sameScalarB]);

        expect(result).toEqual({
            status: 'ambiguous',
            reason: 'Imported Grinder NAM identity is ambiguous in the neural library',
        });
    });

    it('resolves cleanly when duplicate library entries share identical legacy scalars and identical model payloads', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const duplicateA = { ...entryA, id: 'amp-a-copy', name: 'Amp A Copy' };
        const legacyParams = makeScalarOnlyParams(entryA);

        const result = resolveGrinderImportedNeuralPatch(legacyParams, [entryA, duplicateA]);

        expect(result.status).toBe('resolved');
        expect(JSON.parse(result.status === 'resolved' ? result.patch.modelJson : 'null')).toEqual(MODEL_A_DOCUMENT);
    });
});
