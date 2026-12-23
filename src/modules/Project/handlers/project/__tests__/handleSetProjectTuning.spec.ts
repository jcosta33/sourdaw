import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    markDirty: vi.fn(),
    projectStore: {
        value: null as { tuning: { name: string; frequencies: number[] } } | null,
        set: vi.fn(),
    },
}));

vi.mock('../../../stores/projectStore', () => ({
    projectStore: mocks.projectStore,
}));

vi.mock('../../../useCases/projectPersistence/saveProject/markDirty', () => ({
    markDirty: mocks.markDirty,
}));

import { TUNING_FREQUENCY_COUNT } from '../../../models/ScalaTuning';
import { handleSetProjectTuning } from '../handleSetProjectTuning';

function makeTuning(name: string, base = 440) {
    return {
        name,
        frequencies: Array.from({ length: TUNING_FREQUENCY_COUNT }, (_, index) => base * 2 ** ((index - 69) / 12)),
    };
}

describe('handleSetProjectTuning', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectStore.value = { tuning: makeTuning('Equal Temperament', 440) };
        mocks.projectStore.set.mockImplementation((next) => {
            mocks.projectStore.value = next;
        });
    });

    it('writes a cloned tuning and defers markDirty to afterCommit and afterAmbiguousCommit', () => {
        const nextTuning = makeTuning('Just', 432);
        const result = handleSetProjectTuning.execute({
            type: 'setProjectTuning',
            payload: { tuning: nextTuning },
        });

        expect(result).toEqual({
            status: 'written',
            afterCommit: mocks.markDirty,
            afterAmbiguousCommit: mocks.markDirty,
        });
        expect(mocks.markDirty).not.toHaveBeenCalled();
        expect(mocks.projectStore.set).toHaveBeenCalledOnce();
        expect(mocks.projectStore.value?.tuning).toEqual(nextTuning);
        expect(mocks.projectStore.value?.tuning.frequencies).not.toBe(nextTuning.frequencies);
    });

    it('treats an identical tuning as isNoop and no-write', () => {
        const same = makeTuning('Equal Temperament', 440);
        const action = { type: 'setProjectTuning' as const, payload: { tuning: same } };

        expect(handleSetProjectTuning.isNoop?.(action)).toBe(true);
        expect(handleSetProjectTuning.execute(action)).toEqual({ status: 'no-write' });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();
    });

    it('conflicts when no project is open', () => {
        mocks.projectStore.value = null;
        const result = handleSetProjectTuning.execute({
            type: 'setProjectTuning',
            payload: { tuning: makeTuning('Just') },
        });

        expect(result).toEqual({ status: 'conflict', reason: 'No active project is open.' });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();
    });

    it.each([
        ['wrong length', { name: 'Bad', frequencies: [440] }],
        [
            'non-finite frequency',
            { name: 'Bad', frequencies: makeTuning('Bad').frequencies.with(0, Number.POSITIVE_INFINITY) },
        ],
        ['non-positive frequency', { name: 'Bad', frequencies: makeTuning('Bad').frequencies.with(0, 0) }],
        ['non-string name', { name: 123, frequencies: makeTuning('Bad').frequencies }],
    ])('conflicts on invalid tuning (%s)', (_label, tuning) => {
        const executeRaw = handleSetProjectTuning.execute as (action: unknown) => unknown;
        const result = executeRaw({
            type: 'setProjectTuning',
            payload: { tuning },
        });

        expect(result).toEqual({ status: 'conflict', reason: 'Invalid Scala tuning table.' });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();
    });

    it('clones inverse and redo tuning arrays in describe()', () => {
        const prior = mocks.projectStore.value!.tuning;
        const next = makeTuning('Meantone', 415);
        const description = handleSetProjectTuning.describe({
            type: 'setProjectTuning',
            payload: { tuning: next },
        });

        expect(description.label).toBe('Import Scala tuning: Meantone');
        expect(description.inverseAction).toEqual({ type: 'setProjectTuning', payload: { tuning: prior } });
        expect(description.redoAction).toEqual({ type: 'setProjectTuning', payload: { tuning: next } });
        const inverseAction = description.inverseAction;
        const redoAction = description.redoAction;
        const inverseFrequencies =
            inverseAction?.type === 'setProjectTuning' ? inverseAction.payload.tuning.frequencies : undefined;
        const redoFrequencies =
            redoAction?.type === 'setProjectTuning' ? redoAction.payload.tuning.frequencies : undefined;
        expect(inverseFrequencies).not.toBe(prior.frequencies);
        expect(redoFrequencies).not.toBe(next.frequencies);
    });

    it('validates session entries strictly', () => {
        const prior = makeTuning('Prior', 440);
        const next = makeTuning('Next', 432);
        const valid = {
            id: 'e1',
            label: 'Import Scala tuning: Next',
            timestamp: 1,
            action: { type: 'setProjectTuning' as const, payload: { tuning: next } },
            inverseAction: { type: 'setProjectTuning' as const, payload: { tuning: prior } },
            redoAction: { type: 'setProjectTuning' as const, payload: { tuning: next } },
        };

        const validateRaw = handleSetProjectTuning.validateSessionEntry as (entry: unknown) => boolean;
        expect(validateRaw(valid)).toBe(true);
        expect(validateRaw({ ...valid, redoAction: undefined })).toBe(false);
        expect(validateRaw({ ...valid, inverseAction: undefined })).toBe(false);
        expect(validateRaw({ ...valid, inverseAction: null })).toBe(false);
        expect(
            validateRaw({
                ...valid,
                action: { type: 'setProjectTuning', payload: null },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...valid,
                action: {
                    type: 'setProjectTuning',
                    payload: { tuning: { ...next, extra: true } },
                },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...valid,
                redoAction: {
                    type: 'setProjectTuning',
                    payload: { tuning: { name: 'Bad', frequencies: [440] } },
                },
            })
        ).toBe(false);
    });
});
