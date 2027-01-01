import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    markDirty: vi.fn(),
    setPanLawValue: vi.fn(),
    projectStore: {
        value: null as { panLawDb: 0 | -3 | -4.5 | -6 } | null,
        set: vi.fn(),
    },
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setPanLawValue: mocks.setPanLawValue,
}));

vi.mock('../../../stores/projectStore', () => ({
    projectStore: mocks.projectStore,
}));

vi.mock('../../../useCases/projectPersistence/saveProject/markDirty', () => ({
    markDirty: mocks.markDirty,
}));

import { handleSetProjectPanLaw } from '../handleSetProjectPanLaw';

describe('handleSetProjectPanLaw', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectStore.value = { panLawDb: -3 };
        mocks.projectStore.set.mockImplementation((next) => {
            mocks.projectStore.value = next;
        });
    });

    it('writes the pan law, pushes to AudioEngine, and defers markDirty to afterCommit and afterAmbiguousCommit', () => {
        const result = handleSetProjectPanLaw.execute({
            type: 'setProjectPanLaw',
            payload: { panLawDb: -6 },
        });

        expect(result).toEqual({
            status: 'written',
            afterCommit: mocks.markDirty,
            afterAmbiguousCommit: mocks.markDirty,
        });
        expect(mocks.markDirty).not.toHaveBeenCalled();
        expect(mocks.projectStore.set).toHaveBeenCalledOnce();
        expect(mocks.projectStore.value?.panLawDb).toBe(-6);
        expect(mocks.setPanLawValue).toHaveBeenCalledWith(-6);
    });

    it('normalizes -0 to +0 when writing', () => {
        const result = handleSetProjectPanLaw.execute({
            type: 'setProjectPanLaw',
            payload: { panLawDb: -0 as 0 },
        });

        expect(result).toEqual({
            status: 'written',
            afterCommit: mocks.markDirty,
            afterAmbiguousCommit: mocks.markDirty,
        });
        expect(Object.is(mocks.projectStore.value?.panLawDb, 0)).toBe(true);
        expect(Object.is(mocks.setPanLawValue.mock.calls[0]?.[0], 0)).toBe(true);
    });

    it('treats an identical pan law as isNoop and no-write', () => {
        const action = { type: 'setProjectPanLaw' as const, payload: { panLawDb: -3 as const } };

        expect(handleSetProjectPanLaw.isNoop?.(action)).toBe(true);
        expect(handleSetProjectPanLaw.execute(action)).toEqual({ status: 'no-write' });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();
        expect(mocks.setPanLawValue).not.toHaveBeenCalled();
    });

    it('conflicts when no project is open', () => {
        mocks.projectStore.value = null;
        const result = handleSetProjectPanLaw.execute({
            type: 'setProjectPanLaw',
            payload: { panLawDb: -4.5 },
        });

        expect(result).toEqual({ status: 'conflict', reason: 'No active project is open.' });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();
        expect(mocks.setPanLawValue).not.toHaveBeenCalled();
    });

    it.each([
        ['unsupported numeric value', -2],
        ['non-number string', '-3'],
        ['NaN', Number.NaN],
        ['undefined', undefined],
    ])('conflicts on invalid pan law (%s)', (_label, panLawDb) => {
        const executeRaw = handleSetProjectPanLaw.execute as (action: unknown) => unknown;
        const result = executeRaw({
            type: 'setProjectPanLaw',
            payload: { panLawDb },
        });

        expect(result).toEqual({ status: 'conflict', reason: 'Invalid pan law.' });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();
        expect(mocks.setPanLawValue).not.toHaveBeenCalled();
    });

    it('declares canReportConflict and canReapplyAfterDivergence only for valid expectedPanLawDb guards', () => {
        expect(handleSetProjectPanLaw.canReportConflict).toBe(true);
        expect(
            handleSetProjectPanLaw.canReapplyAfterDivergence?.({
                type: 'setProjectPanLaw',
                payload: { panLawDb: -6 },
            })
        ).toBe(false);
        expect(
            handleSetProjectPanLaw.canReapplyAfterDivergence?.({
                type: 'setProjectPanLaw',
                payload: { panLawDb: -6, expectedPanLawDb: -3 },
            })
        ).toBe(true);
        expect(
            handleSetProjectPanLaw.canReapplyAfterDivergence?.({
                type: 'setProjectPanLaw',
                payload: { panLawDb: -6, expectedPanLawDb: -99 as -3 },
            })
        ).toBe(false);
    });

    it('conflicts when expectedPanLawDb is invalid or diverges from live pan law, even when payload matches live', () => {
        mocks.projectStore.value = { panLawDb: -3 };

        const divergedSameLaw = {
            type: 'setProjectPanLaw' as const,
            payload: { panLawDb: -3 as const, expectedPanLawDb: -6 as const },
        };
        const invalidExpected = {
            type: 'setProjectPanLaw' as const,
            payload: { panLawDb: -3 as const, expectedPanLawDb: -12 as -3 },
        };

        expect(handleSetProjectPanLaw.isNoop?.(divergedSameLaw)).toBe(false);
        expect(handleSetProjectPanLaw.execute(divergedSameLaw)).toEqual({ status: 'conflict' });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();

        expect(handleSetProjectPanLaw.isNoop?.(invalidExpected)).toBe(false);
        expect(handleSetProjectPanLaw.execute(invalidExpected)).toEqual({
            status: 'conflict',
            reason: 'Invalid pan law.',
        });
        expect(mocks.projectStore.set).not.toHaveBeenCalled();

        expect(
            handleSetProjectPanLaw.execute({
                type: 'setProjectPanLaw',
                payload: { panLawDb: -4.5, expectedPanLawDb: -3 },
            })
        ).toEqual({
            status: 'written',
            afterCommit: mocks.markDirty,
            afterAmbiguousCommit: mocks.markDirty,
        });
        expect(mocks.projectStore.value.panLawDb).toBe(-4.5);
        expect(mocks.setPanLawValue).toHaveBeenCalledWith(-4.5);
    });

    it('produces exact undo/redo actions guarded with expectedPanLawDb in describe()', () => {
        mocks.projectStore.value = { panLawDb: -3 };
        const description = handleSetProjectPanLaw.describe({
            type: 'setProjectPanLaw',
            payload: { panLawDb: -6 },
        });

        expect(description.label).toBe('Set project pan law: -6 dB');
        expect(description.inverseAction).toEqual({
            type: 'setProjectPanLaw',
            payload: { panLawDb: -3, expectedPanLawDb: -6 },
        });
        expect(description.redoAction).toEqual({
            type: 'setProjectPanLaw',
            payload: { panLawDb: -6, expectedPanLawDb: -3 },
        });
    });

    it('validates session entries strictly, including legacy unguarded and guarded expectedPanLawDb consistency', () => {
        const legacyValid = {
            id: 'e1',
            label: 'Set project pan law: -6 dB',
            timestamp: 1,
            action: { type: 'setProjectPanLaw' as const, payload: { panLawDb: -6 as const } },
            inverseAction: { type: 'setProjectPanLaw' as const, payload: { panLawDb: -3 as const } },
            redoAction: { type: 'setProjectPanLaw' as const, payload: { panLawDb: -6 as const } },
        };
        const guardedValid = {
            ...legacyValid,
            inverseAction: {
                type: 'setProjectPanLaw' as const,
                payload: { panLawDb: -3 as const, expectedPanLawDb: -6 as const },
            },
            redoAction: {
                type: 'setProjectPanLaw' as const,
                payload: { panLawDb: -6 as const, expectedPanLawDb: -3 as const },
            },
        };

        const validateRaw = handleSetProjectPanLaw.validateSessionEntry as (entry: unknown) => boolean;
        expect(validateRaw(legacyValid)).toBe(true);
        expect(validateRaw(guardedValid)).toBe(true);
        expect(validateRaw({ ...legacyValid, redoAction: undefined })).toBe(false);
        expect(validateRaw({ ...legacyValid, inverseAction: null })).toBe(false);
        expect(validateRaw({ ...legacyValid, action: { type: 'setProjectPanLaw', payload: null } })).toBe(false);
        expect(
            validateRaw({
                ...legacyValid,
                action: { type: 'setProjectPanLaw', payload: { panLawDb: -6, extra: true } },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...legacyValid,
                redoAction: { type: 'setProjectPanLaw', payload: { panLawDb: -2 } },
            })
        ).toBe(false);
        // Partial guard (only one leg carries expectedPanLawDb)
        expect(validateRaw({ ...guardedValid, redoAction: legacyValid.redoAction })).toBe(false);
        expect(validateRaw({ ...guardedValid, inverseAction: legacyValid.inverseAction })).toBe(false);
        // Tampered expectedPanLawDb values
        expect(
            validateRaw({
                ...guardedValid,
                inverseAction: { type: 'setProjectPanLaw', payload: { panLawDb: -3, expectedPanLawDb: 0 } },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...guardedValid,
                redoAction: { type: 'setProjectPanLaw', payload: { panLawDb: -6, expectedPanLawDb: 0 } },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...guardedValid,
                redoAction: { type: 'setProjectPanLaw', payload: { panLawDb: -4.5, expectedPanLawDb: -3 } },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...legacyValid,
                action: { type: 'setProjectPanLaw', payload: { panLawDb: -6, expectedPanLawDb: -3 } },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...guardedValid,
                action: { type: 'setProjectPanLaw', payload: { panLawDb: -6, expectedPanLawDb: 0 } },
            })
        ).toBe(false);
        expect(
            validateRaw({
                ...guardedValid,
                action: { type: 'setProjectPanLaw', payload: { panLawDb: -6, expectedPanLawDb: -3 } },
            })
        ).toBe(true);
        expect(
            validateRaw({
                ...legacyValid,
                action: { type: 'setProjectPanLaw', payload: { panLawDb: -6, expectedPanLawDb: undefined } },
            })
        ).toBe(false);
    });
});
