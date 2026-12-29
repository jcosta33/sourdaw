import { afterEach, describe, expect, it } from 'vitest';

import { audioWarpStore, DEFAULT_WARP_SETTINGS, type WarpAlgorithm } from '#/modules/ElasticAudio/stores';
import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { handleSetWarpAlgorithm } from '../handleSetWarpAlgorithm';
import { handleSetWarpPitchShift } from '../handleSetWarpPitchShift';

type PitchAction = Extract<AppAction, { type: 'setWarpPitchShift' }>;
type AlgorithmAction = Extract<AppAction, { type: 'setWarpAlgorithm' }>;

function makeEntry(
    action: AppAction,
    inverseAction: AppAction | null,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    return { action, inverseAction, redoAction };
}

function entryFromDescribe(action: AppAction, description: HandlerDescribeResult): HandlerSessionActionEntry {
    return {
        action,
        inverseAction: description.inverseAction ?? null,
        redoAction: description.redoAction,
    };
}

function seedWarpStore(pitchShiftSemitones: number, algorithm: WarpAlgorithm): void {
    audioWarpStore.set({
        clipSettings: new Map([['c1', { ...DEFAULT_WARP_SETTINGS, pitchShiftSemitones, algorithm }]]),
        defaultAlgorithm: 'repitch',
        globalPitchShift: 0,
    });
}

function semitonesOf(action: AppAction | undefined): number | undefined {
    if (action?.type !== 'setWarpPitchShift') {
        return undefined;
    }
    return action.payload.semitones;
}

describe('warp createExpectedValueHandler validateSessionEntry (#9526)', () => {
    afterEach(() => {
        audioWarpStore.set(null);
    });

    it('accepts describe round-trips for setWarpPitchShift including clamped, -0, and batch values', () => {
        const plain: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: -5 } };
        const guarded: PitchAction = {
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 5, expectedSemitones: 3 },
        };
        const high: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 30 } };
        const low: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: -30 } };
        const negZero: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: -0 } };
        const batchContext: HandlerValidationContext = { actions: [high], actionIndex: 1 };

        seedWarpStore(30, 'repitch');
        const outOfRangeStore = entryFromDescribe(plain, handleSetWarpPitchShift.describe(plain));
        seedWarpStore(3, 'repitch');
        const negZeroDescribed = handleSetWarpPitchShift.describe(negZero);
        const entries = [
            outOfRangeStore,
            entryFromDescribe(plain, handleSetWarpPitchShift.describe(plain)),
            entryFromDescribe(guarded, handleSetWarpPitchShift.describe(guarded)),
            entryFromDescribe(high, handleSetWarpPitchShift.describe(high)),
            entryFromDescribe(low, handleSetWarpPitchShift.describe(low)),
            entryFromDescribe(negZero, negZeroDescribed),
            entryFromDescribe(guarded, handleSetWarpPitchShift.describe(guarded, batchContext)),
        ];
        expect(entries.map((entry) => handleSetWarpPitchShift.validateSessionEntry?.(entry))).toEqual(
            entries.map(() => true)
        );
        expect(Object.is(semitonesOf(negZeroDescribed.redoAction), 0)).toBe(true);
        expect(Object.is(semitonesOf(negZeroDescribed.redoAction), -0)).toBe(false);

        audioWarpStore.set(null);
        const absent = entryFromDescribe(plain, handleSetWarpPitchShift.describe(plain));
        expect(absent.inverseAction).toBeNull();
        expect(handleSetWarpPitchShift.validateSessionEntry?.(absent)).toBe(true);
    });

    it('rejects forged setWarpPitchShift entries including raw unclamped guards', () => {
        const highAction: PitchAction = { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 30 } };
        const validInverse: AppAction = {
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 3, expectedSemitones: 24 },
        };
        const validRedo: AppAction = {
            type: 'setWarpPitchShift',
            payload: { clipId: 'c1', semitones: 24, expectedSemitones: 3 },
        };
        const forgeries: HandlerSessionActionEntry[] = [
            makeEntry(
                highAction,
                { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 3, expectedSemitones: 30 } },
                validRedo
            ),
            makeEntry(highAction, validInverse, {
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 30, expectedSemitones: 3 },
            }),
            makeEntry(highAction, validInverse, {
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 24, expectedSemitones: 4 },
            }),
            makeEntry(highAction, { type: 'setWarpPitchShift', payload: { clipId: 'c1', semitones: 3 } }, validRedo),
            makeEntry(highAction, validInverse, {
                type: 'setWarpPitchShift',
                payload: { clipId: 'c1', semitones: 24 },
            }),
            makeEntry(
                highAction,
                { type: 'setWarpPitchShift', payload: { clipId: 'other', semitones: 3, expectedSemitones: 24 } },
                validRedo
            ),
            makeEntry(highAction, validInverse, undefined),
            makeEntry(highAction, null, validRedo),
            makeEntry(
                highAction,
                {
                    type: 'setWarpAlgorithm',
                    payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'repitch' },
                },
                validRedo
            ),
            makeEntry(
                { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'wsola' } },
                validInverse,
                validRedo
            ),
        ];
        expect(forgeries.map((entry) => handleSetWarpPitchShift.validateSessionEntry?.(entry))).toEqual(
            forgeries.map(() => false)
        );
    });

    it('accepts describe round-trips for setWarpAlgorithm and rejects forgeries', () => {
        seedWarpStore(0, 'repitch');
        const action: AlgorithmAction = { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'wsola' } };
        const described = entryFromDescribe(action, handleSetWarpAlgorithm.describe(action));
        expect(handleSetWarpAlgorithm.validateSessionEntry?.(described)).toBe(true);

        audioWarpStore.set(null);
        const absent = entryFromDescribe(action, handleSetWarpAlgorithm.describe(action));
        expect(handleSetWarpAlgorithm.validateSessionEntry?.(absent)).toBe(true);

        const inverse: AppAction = {
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'repitch', expectedAlgorithm: 'wsola' },
        };
        const redo: AppAction = {
            type: 'setWarpAlgorithm',
            payload: { clipId: 'c1', algorithm: 'wsola', expectedAlgorithm: 'repitch' },
        };
        const forgeries = [
            makeEntry(action, { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'repitch' } }, redo),
            makeEntry(action, inverse, { type: 'setWarpAlgorithm', payload: { clipId: 'c1', algorithm: 'wsola' } }),
            makeEntry(
                action,
                {
                    type: 'setWarpAlgorithm',
                    payload: { clipId: 'c2', algorithm: 'repitch', expectedAlgorithm: 'wsola' },
                },
                redo
            ),
            makeEntry(action, inverse, {
                type: 'setWarpAlgorithm',
                payload: { clipId: 'c1', algorithm: 'other', expectedAlgorithm: 'repitch' },
            }),
            makeEntry(action, null, redo),
            makeEntry(action, inverse),
        ];
        expect(forgeries.map((entry) => handleSetWarpAlgorithm.validateSessionEntry?.(entry))).toEqual([
            false,
            false,
            false,
            false,
            false,
            false,
        ]);
    });
});
