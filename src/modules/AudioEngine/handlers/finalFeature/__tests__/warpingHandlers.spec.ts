import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import { audioWarpStore, DEFAULT_WARP_SETTINGS } from '#/modules/ElasticAudio/stores';

import { handleSetWarpAlgorithm } from '../handleSetWarpAlgorithm';
import { handleSetWarpPitchShift } from '../handleSetWarpPitchShift';

const DEFAULT_STORE_STATE = {
    clipSettings: new Map(),
    defaultAlgorithm: 'repitch' as const,
    globalPitchShift: 0,
};

function resetWarpStore(): void {
    audioWarpStore.set({
        ...DEFAULT_STORE_STATE,
        clipSettings: new Map(),
    });
}

describe('Warping Handlers', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        clearHandlerRegistry();
        clearUndoHistory();
        registerHandlerMap({
            setWarpAlgorithm: handleSetWarpAlgorithm,
            setWarpPitchShift: handleSetWarpPitchShift,
        });
        resetWarpStore();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        resetWarpStore();
    });

    it('handleSetWarpAlgorithm writes real warp store state and returns no-write when store is absent', () => {
        expect(
            handleSetWarpAlgorithm.execute({
                type: 'setWarpAlgorithm',
                payload: { clipId: 'c1', algorithm: 'wsola' },
            })
        ).toEqual({ status: 'written' });
        expect(audioWarpStore.value?.clipSettings.get('c1')?.algorithm).toBe('wsola');

        audioWarpStore.set(null);
        expect(
            handleSetWarpAlgorithm.execute({
                type: 'setWarpAlgorithm',
                payload: { clipId: 'c1', algorithm: 'phase-vocoder' },
            })
        ).toEqual({ status: 'no-write' });
    });

    it('handleSetWarpAlgorithm declares canReportConflict, guards undo/redo, and replays grouped batches', async () => {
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
        if (described.inverseAction?.type !== 'setWarpAlgorithm') {
            throw new Error('Expected setWarpAlgorithm inverseAction');
        }
        expect(handleSetWarpAlgorithm.canReapplyAfterDivergence?.(described.inverseAction)).toBe(true);

        const secondDescribed = handleSetWarpAlgorithm.describe(second, {
            actions: [first, second],
            actionIndex: 1,
        });
        expect(secondDescribed.inverseAction).toEqual({
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'phase-vocoder' },
        });
        expect(secondDescribed.redoAction).toEqual({
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'phase-vocoder', expectedAlgorithm: 'wsola' },
        });

        expect(
            handleSetWarpAlgorithm.execute({
                type: 'setWarpAlgorithm',
                payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'phase-vocoder' },
            })
        ).toEqual({ status: 'conflict' });
        expect(audioWarpStore.value?.clipSettings.get('c1')).toBeUndefined();

        await executeAppActionBatch([first, second]);
        expect(audioWarpStore.value?.clipSettings.get('c1')?.algorithm).toBe('phase-vocoder');

        await undo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.algorithm).toBe('wsola');

        await undo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.algorithm).toBe('repitch');

        await redo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.algorithm).toBe('wsola');

        await redo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.algorithm).toBe('phase-vocoder');
    });

    it('handleSetWarpPitchShift writes real clamped warp store state and returns no-write when store is absent', () => {
        expect(
            handleSetWarpPitchShift.execute({ type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 12 } })
        ).toEqual({
            status: 'written',
        });
        expect(audioWarpStore.value?.clipSettings.get('c1')?.pitchShiftSemitones).toBe(12);

        audioWarpStore.set(null);
        expect(
            handleSetWarpPitchShift.execute({ type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 4 } })
        ).toEqual({ status: 'no-write' });
    });

    it('handleSetWarpPitchShift validates finiteness, normalizes -0, clamps, and replays grouped batches', async () => {
        expect(handleSetWarpPitchShift.canReportConflict).toBe(true);

        // -0 normalizes to +0 for isNoop and describe()
        const negZero = { type: 'setWarpPitchShift' as const, payload: { clipId: 'c1', semitones: -0 } };
        expect(handleSetWarpPitchShift.isNoop?.(negZero)).toBe(true);
        const negZeroDescribed = handleSetWarpPitchShift.describe(negZero);
        if (
            negZeroDescribed.inverseAction?.type !== 'setWarpPitchShift' ||
            negZeroDescribed.redoAction?.type !== 'setWarpPitchShift'
        ) {
            throw new Error('Expected setWarpPitchShift inverse and redo actions');
        }
        expect(Object.is(negZeroDescribed.inverseAction.payload.expectedSemitones, 0)).toBe(true);
        expect(Object.is(negZeroDescribed.redoAction.payload.semitones, 0)).toBe(true);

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
        if (described.inverseAction?.type !== 'setWarpPitchShift') {
            throw new Error('Expected setWarpPitchShift inverseAction');
        }
        expect(handleSetWarpPitchShift.canReapplyAfterDivergence?.(described.inverseAction)).toBe(true);

        const second = { type: 'setWarpPitchShift' as const, payload: { clipId: 'c1', semitones: -30 } };
        const secondDescribed = handleSetWarpPitchShift.describe(second, {
            actions: [unclamped, second],
            actionIndex: 1,
        });
        expect(secondDescribed.inverseAction).toEqual({
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 24, expectedSemitones: -24 },
        });
        expect(secondDescribed.redoAction).toEqual({
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: -24, expectedSemitones: 24 },
        });

        // Non-finite inputs rejected by validate, canReapplyAfterDivergence, and execute
        const nanValue = { type: 'setWarpPitchShift' as const, payload: { clipId: 'c1', semitones: Number.NaN } };
        const infExpected = {
            type: 'setWarpPitchShift' as const,
            payload: { clipId: 'c1', semitones: 0, expectedSemitones: Number.POSITIVE_INFINITY },
        };
        const nanExpected = {
            type: 'setWarpPitchShift' as const,
            payload: { clipId: 'c1', semitones: 0, expectedSemitones: Number.NaN },
        };
        expect(handleSetWarpPitchShift.validate?.(nanValue, { actions: [nanValue], actionIndex: 0 })).toBe(false);
        expect(handleSetWarpPitchShift.validate?.(infExpected, { actions: [infExpected], actionIndex: 0 })).toBe(false);
        expect(handleSetWarpPitchShift.canReapplyAfterDivergence?.(nanExpected)).toBe(false);
        expect(handleSetWarpPitchShift.execute(nanValue)).toEqual({
            status: 'conflict',
            reason: 'Pitch shift semitones must be finite.',
        });
        expect(handleSetWarpPitchShift.execute(infExpected)).toEqual({
            status: 'conflict',
            reason: 'Pitch shift semitones must be finite.',
        });

        // Diverged expectedSemitones refuses with conflict and leaves store unchanged.
        expect(
            handleSetWarpPitchShift.execute({
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 0, expectedSemitones: 7 },
            })
        ).toEqual({ status: 'conflict' });
        expect(audioWarpStore.value?.clipSettings.get('c1')?.pitchShiftSemitones).toBe(3);

        // Real grouped batch replay
        await executeAppActionBatch([unclamped, second]);
        expect(audioWarpStore.value?.clipSettings.get('c1')?.pitchShiftSemitones).toBe(-24);

        await undo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.pitchShiftSemitones).toBe(24);

        await undo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.pitchShiftSemitones).toBe(3);

        await redo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.pitchShiftSemitones).toBe(24);

        await redo();
        expect(audioWarpStore.value?.clipSettings.get('c1')?.pitchShiftSemitones).toBe(-24);
    });
});
