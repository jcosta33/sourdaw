import { beforeEach, describe, expect, it, vi } from 'vitest';

import { audioWarpStore, DEFAULT_WARP_SETTINGS } from '#/modules/ElasticAudio/stores';

import { handleSetWarpAlgorithm } from '../handleSetWarpAlgorithm';
import { handleSetWarpPitchShift } from '../handleSetWarpPitchShift';

const mocks = vi.hoisted(() => ({
    setWarpAlgorithm: vi.fn(),
    setPitchShift: vi.fn(),
}));

vi.mock('#/modules/ElasticAudio/useCases', () => ({
    setWarpAlgorithm: mocks.setWarpAlgorithm,
    setPitchShift: mocks.setPitchShift,
}));

describe('Warping Handlers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        audioWarpStore.set({
            clipSettings: new Map(),
            defaultAlgorithm: 'repitch',
            globalPitchShift: 0,
        });
    });

    it('handleSetWarpAlgorithm delegates to use case', () => {
        expect(
            handleSetWarpAlgorithm.execute({
                type: 'setWarpAlgorithm',
                payload: { clipId: 'c1', algorithm: 'wsola' },
            })
        ).toEqual({ status: 'written' });
        expect(mocks.setWarpAlgorithm).toHaveBeenCalledWith('c1', 'wsola');
    });

    it('handleSetWarpAlgorithm declares canReportConflict, guards undo/redo, and projects grouped prefix state', () => {
        expect(handleSetWarpAlgorithm.canReportConflict).toBe(true);
        const first = { type: 'setWarpAlgorithm' as const, payload: { clipId: 'c1', algorithm: 'wsola' } };
        const second = { type: 'setWarpAlgorithm' as const, payload: { clipId: 'c1', algorithm: 'phase-vocoder' } };

        expect(handleSetWarpAlgorithm.canReapplyAfterDivergence?.(first)).toBe(false);

        const described = handleSetWarpAlgorithm.describe(first);
        expect(described.inverseAction).toEqual({
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'repitch', expectedAlgorithm: 'wsola' },
        });
        expect(described.redoAction).toEqual({
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'repitch' },
        });
        expect(handleSetWarpAlgorithm.canReapplyAfterDivergence?.(described.inverseAction!)).toBe(true);

        // Grouped prefix projection: second action sees first's 'wsola', not store's 'repitch'.
        const secondDescribed = handleSetWarpAlgorithm.describe(second, {
            actions: [first, second],
            actionIndex: 1,
        });
        expect(secondDescribed.inverseAction).toEqual({
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'phase-vocoder' },
        });

        // Diverged expectedAlgorithm refuses with conflict without calling the use case.
        expect(
            handleSetWarpAlgorithm.execute({
                type: 'setWarpAlgorithm',
                payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'phase-vocoder' },
            })
        ).toEqual({ status: 'conflict' });
        expect(mocks.setWarpAlgorithm).not.toHaveBeenCalled();
    });

    it('handleSetWarpPitchShift delegates to use case', () => {
        expect(
            handleSetWarpPitchShift.execute({ type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 12 } })
        ).toEqual({
            status: 'written',
        });
        expect(mocks.setPitchShift).toHaveBeenCalledWith('c1', 12);
    });

    it('handleSetWarpPitchShift declares canReportConflict, clamps inverse/redo, refuses non-finite values, and projects prefix state', () => {
        expect(handleSetWarpPitchShift.canReportConflict).toBe(true);
        audioWarpStore.set({
            clipSettings: new Map([['c1', { ...DEFAULT_WARP_SETTINGS, pitchShiftSemitones: 3 }]]),
            defaultAlgorithm: 'repitch',
            globalPitchShift: 0,
        });

        const unclamped = { type: 'setWarpPitchShift' as const, payload: { clipId: 'c1', semitones: 40 } };
        const described = handleSetWarpPitchShift.describe(unclamped);
        expect(described.inverseAction).toEqual({
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 3, expectedSemitones: 24 },
        });
        expect(described.redoAction).toEqual({
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 24, expectedSemitones: 3 },
        });
        expect(handleSetWarpPitchShift.canReapplyAfterDivergence?.(described.inverseAction!)).toBe(true);

        // Grouped prefix projection: second action sees clamped 24 from first action.
        const second = { type: 'setWarpPitchShift' as const, payload: { clipId: 'c1', semitones: -30 } };
        const secondDescribed = handleSetWarpPitchShift.describe(second, {
            actions: [unclamped, second],
            actionIndex: 1,
        });
        expect(secondDescribed.inverseAction).toEqual({
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 24, expectedSemitones: -24 },
        });

        // Non-finite semitones or expectedSemitones refuse cleanly.
        expect(
            handleSetWarpPitchShift.execute({
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: Number.NaN },
            })
        ).toEqual({ status: 'conflict', reason: 'Pitch shift semitones must be finite.' });
        expect(
            handleSetWarpPitchShift.execute({
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 0, expectedSemitones: Number.POSITIVE_INFINITY },
            })
        ).toEqual({ status: 'conflict', reason: 'Pitch shift semitones must be finite.' });

        // Diverged expectedSemitones refuses with conflict.
        expect(
            handleSetWarpPitchShift.execute({
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 0, expectedSemitones: 7 },
            })
        ).toEqual({ status: 'conflict' });
        expect(mocks.setPitchShift).not.toHaveBeenCalled();
    });
});
