import { describe, expect, it } from 'vitest';

import { projectClipLoopExpansion } from '../clipLoopProjection';
import { projectLoopedClipFadeEnvelope } from '../projectLoopedClipFadeEnvelope';
import { windowLoopedClipFadeRamp } from '../windowLoopedClipFadeRamp';

const loop = projectClipLoopExpansion({ clipDurationBeats: 9, configuredLoopLengthBeats: 4, loopEnabled: true });
const seconds = (beat: number) => beat / 2;
const clip = { startBeat: 0, endBeat: 9, fadeInBeats: 0, fadeOutBeats: 0 };

describe('looped clip fade projection', () => {
    it('keeps a release continuous across the last repeat and clips its held level on seek', () => {
        const { fadeOut } = projectLoopedClipFadeEnvelope({
            clip: { ...clip, fadeOutBeats: 2 },
            loop,
            beatToSeconds: seconds,
        });
        expect(fadeOut).toEqual({ startTime: 3.5, endTime: 4.5, startGain: 1, endGain: 0 });
        expect(windowLoopedClipFadeRamp(fadeOut!, seconds(7.9), seconds(8.1))).toEqual([
            { time: seconds(7.9), gain: expect.closeTo(0.55, 10), kind: 'set' },
            { time: seconds(8.1), gain: expect.closeTo(0.45, 10), kind: 'linear' },
        ]);
        expect(windowLoopedClipFadeRamp(fadeOut!, seconds(8.25), seconds(9))).toEqual([
            { time: seconds(8.25), gain: 0.375, kind: 'set' },
            { time: seconds(9), gain: 0, kind: 'linear' },
        ]);
    });

    it('keeps an attack continuous across the first repeat while leaving a contained release alone', () => {
        const projection = projectLoopedClipFadeEnvelope({
            clip: { ...clip, fadeInBeats: 4.5, fadeOutBeats: 0.75 },
            loop,
            beatToSeconds: seconds,
        });
        expect(projection.fadeOut).toBeUndefined();
        expect(windowLoopedClipFadeRamp(projection.fadeIn!, seconds(3.9), seconds(4.1))).toEqual([
            { time: seconds(3.9), gain: expect.closeTo(3.9 / 4.5, 10), kind: 'set' },
            { time: seconds(4.1), gain: expect.closeTo(4.1 / 4.5, 10), kind: 'linear' },
        ]);
    });

    it('uses the integrated clock across a tempo change', () => {
        const tempoStep = (beat: number) => (beat <= 8 ? beat / 2 : 4 + beat - 8);
        const { fadeOut } = projectLoopedClipFadeEnvelope({
            clip: { ...clip, fadeOutBeats: 2 },
            loop,
            beatToSeconds: tempoStep,
        });
        expect(windowLoopedClipFadeRamp(fadeOut!, tempoStep(7.9), tempoStep(8.1))).toEqual([
            { time: tempoStep(7.9), gain: expect.closeTo(0.7, 10), kind: 'set' },
            { time: tempoStep(8.1), gain: expect.closeTo(0.6, 10), kind: 'linear' },
        ]);
    });

    it('leaves a fade touching the repeat boundary to the existing edge scheduler', () => {
        expect(
            projectLoopedClipFadeEnvelope({
                clip: { ...clip, fadeInBeats: 4, fadeOutBeats: 1 },
                loop,
                beatToSeconds: seconds,
            })
        ).toEqual({ fadeIn: undefined, fadeOut: undefined });
    });

    it('holds the ramp endpoints outside its active interval without a seam fade', () => {
        const { fadeOut } = projectLoopedClipFadeEnvelope({
            clip: { ...clip, fadeOutBeats: 2 },
            loop,
            beatToSeconds: seconds,
        });
        expect(windowLoopedClipFadeRamp(fadeOut!, 2, 3)).toEqual([{ time: 2, gain: 1, kind: 'set' }]);
        expect(windowLoopedClipFadeRamp(fadeOut!, 5, 6)).toEqual([{ time: 5, gain: 0, kind: 'set' }]);
        expect(windowLoopedClipFadeRamp(fadeOut!, 3, 5)).toEqual([
            { time: 3, gain: 1, kind: 'set' },
            { time: 3.5, gain: 1, kind: 'set' },
            { time: 4.5, gain: 0, kind: 'linear' },
        ]);
    });

    it('preserves partial endpoints and orders an overlapping release after the attack', () => {
        const projection = projectLoopedClipFadeEnvelope({
            clip: {
                ...clip,
                fadeInBeats: 5,
                fadeOutBeats: 5,
                fadeInStartGain: 0.2,
                fadeInEndGain: 0.8,
                fadeOutStartGain: 0.9,
                fadeOutEndGain: 0.1,
            },
            loop,
            beatToSeconds: seconds,
        });
        expect(projection.fadeIn).toEqual({ startTime: 0, endTime: 2.5, startGain: 0.2, endGain: 0.8 });
        expect(projection.fadeOut).toEqual({
            startTime: 2.5,
            endTime: 4.5,
            startGain: expect.closeTo(0.74, 10),
            endGain: 0.1,
        });
    });

    it('retains only a genuinely crossing side after the standard half-duration clamp', () => {
        const projection = projectLoopedClipFadeEnvelope({
            clip: { ...clip, fadeInBeats: 9, fadeOutBeats: 9 },
            loop,
            beatToSeconds: seconds,
        });
        expect(projection.fadeIn?.endTime).toBe(2.25);
        expect(projection.fadeOut?.startTime).toBe(2.25);
    });
});
