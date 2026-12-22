import { describe, expect, it } from 'vitest';

import {
    countClipLoopPasses,
    MAX_CLIP_LOOP_ITERATIONS,
    MIN_CLIP_LOOP_LENGTH_BEATS,
    projectClipLoopExpansion,
} from '../clipLoopProjection';

type StepGrid = { step: number; offsetBeats: number };

/** Every clip built from whole steps of a grid whose pass count differs from the whole-number ceiling. */
function miscountedClips({ step, offsetBeats }: StepGrid) {
    const mismatches: Array<{ startStep: number; loopSteps: number; durationSteps: number; counted: number }> = [];
    for (let startStep = 0; startStep < 6; startStep++) {
        for (let loopSteps = 1; loopSteps <= 12; loopSteps++) {
            for (let durationSteps = 1; durationSteps <= 48; durationSteps++) {
                const startBeat = offsetBeats + startStep * step;
                const endBeat = offsetBeats + (startStep + durationSteps) * step;
                const { iterationCount } = projectClipLoopExpansion({
                    clipDurationBeats: endBeat - startBeat,
                    configuredLoopLengthBeats: loopSteps * step,
                    loopEnabled: true,
                });
                if (iterationCount !== Math.ceil(durationSteps / loopSteps)) {
                    mismatches.push({ startStep, loopSteps, durationSteps, counted: iterationCount });
                }
            }
        }
    }
    return mismatches;
}

function passesOf(clipDurationBeats: number, loopLengthBeats: number): number {
    return projectClipLoopExpansion({
        clipDurationBeats,
        configuredLoopLengthBeats: loopLengthBeats,
        loopEnabled: true,
    }).iterationCount;
}

describe('projectClipLoopExpansion pass count', () => {
    it.each(
        [
            { grid: '1/3', step: 1 / 3 },
            { grid: '1/6', step: 1 / 6 },
            { grid: '1/5', step: 1 / 5 },
        ].flatMap((grid) => [0, 10_000, 30_000].map((offsetBeats) => ({ ...grid, offsetBeats })))
    )('counts whole-step clips exactly on the $grid grid at beat $offsetBeats', ({ step, offsetBeats }) => {
        expect(miscountedClips({ step, offsetBeats })).toEqual([]);
    });

    it.each([0, 10_000, 30_000])('counts whole-step clips exactly on the 1/4 grid at beat %d', (offsetBeats) => {
        expect(miscountedClips({ step: 1 / 4, offsetBeats })).toEqual([]);
    });

    it.each([1 / 480, 1e-6, 5e-10, 5e-11])('keeps a real last pass of %d beats', (remainderBeats) => {
        expect(passesOf(4 + remainderBeats, 1)).toBe(5);
    });

    it('takes a remainder at the rounding scale of a clip length for rounding', () => {
        expect(passesOf(4 + 2e-11, 1)).toBe(4);
    });

    it('never counts fewer than one pass', () => {
        expect([countClipLoopPasses(0, 1), countClipLoopPasses(2e-11, 1)]).toEqual([1, 1]);
    });
});

describe('projectClipLoopExpansion', () => {
    it('enforces the project-tick floor and the shared maximum iteration count', () => {
        expect(
            projectClipLoopExpansion({
                clipDurationBeats: 1,
                configuredLoopLengthBeats: Number.MIN_VALUE,
                loopEnabled: true,
            })
        ).toEqual({ iterationCount: 480, loopLengthBeats: MIN_CLIP_LOOP_LENGTH_BEATS });

        expect(
            projectClipLoopExpansion({
                clipDurationBeats: 10,
                configuredLoopLengthBeats: Number.MIN_VALUE,
                loopEnabled: true,
            })
        ).toEqual({
            iterationCount: MAX_CLIP_LOOP_ITERATIONS,
            loopLengthBeats: 10 / MAX_CLIP_LOOP_ITERATIONS,
        });
    });

    it('bounds malformed persisted data and leaves disabled clips dormant', () => {
        expect(
            projectClipLoopExpansion({
                clipDurationBeats: 0,
                configuredLoopLengthBeats: 2,
                loopEnabled: true,
            })
        ).toEqual({ iterationCount: 0, loopLengthBeats: MIN_CLIP_LOOP_LENGTH_BEATS });
        expect(
            projectClipLoopExpansion({
                clipDurationBeats: 8,
                configuredLoopLengthBeats: Number.NaN,
                loopEnabled: true,
            })
        ).toEqual({ iterationCount: 1, loopLengthBeats: 8 });
        expect(
            projectClipLoopExpansion({
                clipDurationBeats: 8,
                configuredLoopLengthBeats: 2,
                loopEnabled: false,
            })
        ).toEqual({ iterationCount: 1, loopLengthBeats: 8 });
    });
});
