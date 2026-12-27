import { describe, expect, it } from 'vitest';

import { parseGrinderNamFile } from '../../services/parseGrinderNamFile';
import { needsGrinderNeuralLibraryRestore, resolveGrinderImportedNeuralPatch } from '../GrinderNeuralModelContent';
import { grinderNeuralModelDigest, grinderNeuralProfileParams } from '../GrinderNeuralProfileParams';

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
    const entries = grinderNeuralProfileParams({ ...entry.profile, model: null, modelDigest: null });
    return {
        neuralEnabled: 1,
        engineMode: 1,
        neuralModelMode: 1,
        ...Object.fromEntries(entries),
    };
}

function makeSavedParams(entry: ReturnType<typeof makeImportedEntry>): Record<string, number> {
    return {
        neuralEnabled: 1,
        engineMode: 1,
        neuralModelMode: 1,
        ...Object.fromEntries(grinderNeuralProfileParams(entry.profile)),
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

    it('ignores earlier pre-digest library entries with matching scalars when resolving a valid 64-bit digest', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const legacyNoModel = {
            ...entryA,
            id: 'legacy-no-model',
            profile: { ...entryA.profile, model: null, modelDigest: null },
        };
        const legacyWrongModel = {
            ...entryB,
            id: 'legacy-wrong-model',
            profile: { ...entryA.profile, model: entryB.profile.model, modelDigest: null },
        };
        const digestParams = makeSavedParams(entryA);

        const afterNoModel = resolveGrinderImportedNeuralPatch(digestParams, [legacyNoModel, entryA]);
        expect(afterNoModel.status).toBe('resolved');
        expect(afterNoModel.status === 'resolved' ? afterNoModel.modelDigest : null).toBe(entryA.profile.modelDigest);
        expect(JSON.parse(afterNoModel.status === 'resolved' ? afterNoModel.patch.modelJson : 'null')).toEqual(
            MODEL_A_DOCUMENT
        );

        const afterWrongModel = resolveGrinderImportedNeuralPatch(digestParams, [legacyWrongModel, entryA]);
        expect(afterWrongModel.status).toBe('resolved');
        expect(afterWrongModel.status === 'resolved' ? afterWrongModel.modelDigest : null).toBe(
            entryA.profile.modelDigest
        );
        expect(JSON.parse(afterWrongModel.status === 'resolved' ? afterWrongModel.patch.modelJson : 'null')).toEqual(
            MODEL_A_DOCUMENT
        );
    });

    it('returns ambiguous regardless of entry order when a legacy scalar-only record matches both a model-less entry and a modeled entry', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const legacyNoModel = {
            ...entryA,
            id: 'legacy-no-model',
            profile: { ...entryA.profile, model: null, modelDigest: null },
        };
        const legacyParams = makeScalarOnlyParams(entryA);

        expect(resolveGrinderImportedNeuralPatch(legacyParams, [legacyNoModel, entryA])).toEqual({
            status: 'ambiguous',
            reason: 'Imported Grinder NAM identity is ambiguous in the neural library',
        });
        expect(resolveGrinderImportedNeuralPatch(legacyParams, [entryA, legacyNoModel])).toEqual({
            status: 'ambiguous',
            reason: 'Imported Grinder NAM identity is ambiguous in the neural library',
        });
    });

    it.each([
        ['null digest word', { neuralCustomModelDigest0: null }],
        ['string digest word', { neuralCustomModelDigest0: '0102' }],
    ])('returns unavailable when a non-numeric %s accompanies matching scalars', (_label, badDigest) => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const parameterValues: Record<string, unknown> = {
            ...makeScalarOnlyParams(entryA),
            ...badDigest,
        };

        expect(resolveGrinderImportedNeuralPatch(parameterValues, [entryA])).toEqual({
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        });
    });

    it('derives a canonical non-empty digest for a pre-digest modeled library entry without mutating it', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const legacyModeledA = {
            ...entryA,
            id: 'legacy-modeled-a',
            profile: { ...entryA.profile, modelDigest: null },
        };
        const expectedDigest = grinderNeuralModelDigest(entryA.profile.model!);

        const result = resolveGrinderImportedNeuralPatch(makeScalarOnlyParams(entryA), [legacyModeledA]);

        expect(result.status).toBe('resolved');
        expect(result.status === 'resolved' ? result.modelDigest : null).toBe(expectedDigest);
        expect(result.status === 'resolved' ? result.patch.profile.modelDigest : null).toBe(expectedDigest);
        expect(legacyModeledA.profile.modelDigest).toBeNull();
    });

    it('produces identical digest metadata for [legacyModeledA, digestedA] and [digestedA, legacyModeledA]', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const legacyModeledA = {
            ...entryA,
            id: 'legacy-modeled-a',
            profile: { ...entryA.profile, modelDigest: null },
        };
        const legacyParams = makeScalarOnlyParams(entryA);

        const legacyFirst = resolveGrinderImportedNeuralPatch(legacyParams, [legacyModeledA, entryA]);
        const digestedFirst = resolveGrinderImportedNeuralPatch(legacyParams, [entryA, legacyModeledA]);

        expect(legacyFirst.status).toBe('resolved');
        expect(digestedFirst.status).toBe('resolved');
        expect(legacyFirst.status === 'resolved' ? legacyFirst.modelDigest : null).toBe(entryA.profile.modelDigest);
        expect(digestedFirst.status === 'resolved' ? digestedFirst.modelDigest : null).toBe(entryA.profile.modelDigest);
        expect(legacyFirst.status === 'resolved' ? legacyFirst.patch.profile.modelDigest : null).toBe(
            entryA.profile.modelDigest
        );
        expect(digestedFirst.status === 'resolved' ? digestedFirst.patch.profile.modelDigest : null).toBe(
            entryA.profile.modelDigest
        );
    });

    it('matches a digested project record against a pre-digest modeled library entry via derived canonical digest while rejecting wrong-model and model-less pre-digest entries', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const entryB = makeImportedEntry('amp-b', MODEL_B_DOCUMENT);
        const preDigestModeledB = {
            ...entryB,
            id: 'pre-digest-modeled-b',
            profile: { ...entryB.profile, modelDigest: null },
        };
        const preDigestModeledA = {
            ...entryA,
            id: 'pre-digest-modeled-a',
            profile: { ...entryA.profile, modelDigest: null },
        };
        const preDigestModelLessB = {
            ...entryB,
            id: 'pre-digest-model-less-b',
            profile: { ...entryB.profile, model: null, modelDigest: null },
        };
        const digestBParams = makeSavedParams(entryB);

        const resolved = resolveGrinderImportedNeuralPatch(digestBParams, [
            preDigestModelLessB,
            preDigestModeledA,
            preDigestModeledB,
        ]);
        expect(resolved.status).toBe('resolved');
        expect(resolved.status === 'resolved' ? resolved.modelDigest : null).toBe(entryB.profile.modelDigest);
        expect(resolved.status === 'resolved' ? resolved.patch.profile.modelDigest : null).toBe(
            entryB.profile.modelDigest
        );
        expect(JSON.parse(resolved.status === 'resolved' ? resolved.patch.modelJson : 'null')).toEqual(
            MODEL_B_DOCUMENT
        );

        expect(resolveGrinderImportedNeuralPatch(digestBParams, [preDigestModelLessB, preDigestModeledA])).toEqual({
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        });
    });

    it('treats Digest1..3-only partial digests omitting Digest0 as requiring library restore and unavailable', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const partialWithoutDigest0: Record<string, number> = {
            neuralEnabled: 1,
            engineMode: 1,
            neuralModelMode: 1,
            neuralCustomModelDigest1: 0x0304,
            neuralCustomModelDigest2: 0x0506,
            neuralCustomModelDigest3: 0x0708,
        };

        expect(needsGrinderNeuralLibraryRestore(partialWithoutDigest0)).toBe(true);
        expect(resolveGrinderImportedNeuralPatch(partialWithoutDigest0, [entryA])).toEqual({
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        });

        // Even when matching scalars accompany Digest1..3 without Digest0, fail closed instead of falling back.
        const withMatchingScalars = {
            ...makeScalarOnlyParams(entryA),
            neuralCustomModelDigest1: 0x0304,
            neuralCustomModelDigest2: 0x0506,
            neuralCustomModelDigest3: 0x0708,
        };
        expect(needsGrinderNeuralLibraryRestore(withMatchingScalars)).toBe(true);
        expect(resolveGrinderImportedNeuralPatch(withMatchingScalars, [entryA])).toEqual({
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        });
    });

    it('distinguishes model-less pre-digest entries (none), model-less digested entries (unavailable), and pre-#5209 undefined model entries (ambiguous)', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const legacyParams = makeScalarOnlyParams(entryA);

        const modelLessPreDigest = {
            ...entryA,
            id: 'model-less-pre-digest',
            profile: { ...entryA.profile, model: null, modelDigest: null },
        };
        expect(resolveGrinderImportedNeuralPatch(legacyParams, [modelLessPreDigest])).toEqual({ status: 'none' });

        const modelLessDigested = {
            ...entryA,
            id: 'model-less-digested',
            profile: { ...entryA.profile, model: null, modelDigest: entryA.profile.modelDigest },
        };
        expect(resolveGrinderImportedNeuralPatch(legacyParams, [modelLessDigested])).toEqual({
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        });

        const pre5209UndefinedModel = {
            ...entryA,
            id: 'pre-5209-undefined',
            profile: {
                ...entryA.profile,
                model: undefined as unknown as null,
                modelDigest: null,
            },
        };
        expect(resolveGrinderImportedNeuralPatch(legacyParams, [pre5209UndefinedModel, entryA])).toEqual({
            status: 'ambiguous',
            reason: 'Imported Grinder NAM identity is ambiguous in the neural library',
        });
    });

    it.each([
        ['builtin mode 0', 0],
        ['boundary mode 0.5', 0.5],
        ['omitted mode', undefined],
        ['non-numeric mode', '1' as unknown as number],
    ])('treats %s with stale digest words as built-in (no restore, status none)', (_label, mode) => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const parameterValues: Record<string, unknown> = {
            ...makeSavedParams(entryA),
            neuralModelMode: mode,
        };

        expect(needsGrinderNeuralLibraryRestore(parameterValues)).toBe(false);
        expect(resolveGrinderImportedNeuralPatch(parameterValues, [entryA])).toEqual({ status: 'none' });
    });

    it('treats all-four cleared digest words (-1) as a cleared digest while partial -1 still fails closed as unavailable', () => {
        const entryA = makeImportedEntry('amp-a', MODEL_A_DOCUMENT);
        const clearedDigest = {
            neuralCustomModelDigest0: -1,
            neuralCustomModelDigest1: -1,
            neuralCustomModelDigest2: -1,
            neuralCustomModelDigest3: -1,
        };
        const legacyModelLessA = {
            ...entryA,
            id: 'legacy-model-less-a',
            profile: { ...entryA.profile, model: null, modelDigest: null },
        };

        // All four words cleared (-1) with no legacy scalars needs no restore and resolves to none.
        expect(needsGrinderNeuralLibraryRestore({ neuralModelMode: 1, ...clearedDigest })).toBe(false);
        expect(resolveGrinderImportedNeuralPatch({ neuralModelMode: 1, ...clearedDigest }, [entryA])).toEqual({
            status: 'none',
        });

        // All four words cleared (-1) with legacy scalars matching a model-less entry resolves to none (not unavailable).
        const clearedWithScalars = { ...makeScalarOnlyParams(entryA), ...clearedDigest };
        expect(resolveGrinderImportedNeuralPatch(clearedWithScalars, [legacyModelLessA])).toEqual({
            status: 'none',
        });

        // Partial -1 (only one or three words set to -1) is NOT a valid cleared sentinel and fails closed.
        expect(
            resolveGrinderImportedNeuralPatch({ ...makeScalarOnlyParams(entryA), neuralCustomModelDigest0: -1 }, [
                entryA,
            ])
        ).toEqual({
            status: 'unavailable',
            reason: 'Imported Grinder NAM content is unavailable in the neural library',
        });
    });
});
