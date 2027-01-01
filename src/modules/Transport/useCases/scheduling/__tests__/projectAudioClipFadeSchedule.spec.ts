import { describe, expect, it } from 'vitest';

import { projectAudioClipFadeSchedule } from '../projectAudioClipFadeSchedule';

const first = { soundStartTime: 4, audibleStartTime: 4, playDuration: 2, preRollSeconds: 0 };
const programme = {
    first,
    last: first,
    now: 0,
    clipGain: 0.25,
    fadeInEndTime: null,
    fadeOut: null,
    microFadeIn: true,
    microFadeOut: true,
};

describe('projectAudioClipFadeSchedule', () => {
    it('combines two crossing slopes without resetting the attack', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            microFadeIn: false,
            microFadeOut: false,
            crossingFades: {
                fadeIn: { startTime: 4, endTime: 5, startGain: 0, endGain: 0.8 },
                fadeOut: { startTime: 5.5, endTime: 7, startGain: 0.8, endGain: 0 },
            },
        });
        expect(result.events).toEqual([
            { kind: 'set', gain: 0, time: 4 },
            { kind: 'linear', gain: 0.8, time: 5 },
            { kind: 'set', gain: 0.8, time: 5.5 },
            { kind: 'linear', gain: expect.closeTo(0.8 / 1.5, 10), time: 6 },
        ]);
    });

    it('starts a late seek at the held crossing release gain', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            now: 5.25,
            crossingFades: { fadeOut: { startTime: 4.5, endTime: 5.7, startGain: 1, endGain: 0 } },
        });
        expect(result.initialGain).toBeCloseTo(0.375, 10);
        expect(result.events[0]?.gain).toBeCloseTo(0.375, 10);
        expect(result.events[0]?.time).toBe(5.25);
    });

    it('keeps a contained release after a crossing attack', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            fadeOut: { endTime: 6, duration: 0.5 },
            crossingFades: { fadeIn: { startTime: 3, endTime: 5, startGain: 0, endGain: 1 } },
        });
        expect(result.events).toEqual([
            { kind: 'set', gain: 0.5, time: 4 },
            { kind: 'linear', gain: 1, time: 5 },
            { kind: 'set', gain: 1, time: 5.5 },
            { kind: 'linear', gain: 0, time: 6 },
        ]);
    });

    it('keeps a partial release behind a crossing attack on the whole prepared pass', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            first: { ...first, playDuration: 0.5 },
            last: { ...first, soundStartTime: 4.5, playDuration: 1.5 },
            fadeInEndTime: null,
            fadeOut: { endTime: 6, duration: 1.5, startGain: 0.9, endGain: 0.1 },
            crossingFades: { fadeIn: { startTime: 3, endTime: 5, startGain: 0.2, endGain: 0.8 } },
            microFadeIn: false,
            microFadeOut: false,
        });
        expect(result.events).toEqual([
            { kind: 'set', gain: expect.closeTo(0.5, 10), time: 4 },
            { kind: 'linear', gain: 0.8, time: 5 },
            { kind: 'set', gain: expect.closeTo(0.9 - 0.8 / 3, 10), time: 5 },
            { kind: 'linear', gain: 0.1, time: 6 },
        ]);
    });

    it('retains a partial attack plateau once when its true tail micro-fades', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            fadeInEndTime: null,
            fadeOut: null,
            crossingHasPartialFade: true,
            crossingFades: { fadeIn: { startTime: 3, endTime: 5, startGain: 0, endGain: 0.5 } },
            microFadeIn: false,
            microFadeOut: true,
        });
        expect(result.events).toEqual([
            { kind: 'set', gain: 0.25, time: 4 },
            { kind: 'linear', gain: 0.5, time: 5 },
            { kind: 'set', gain: 0.5, time: 5.997 },
            { kind: 'linear', gain: 0, time: 6 },
        ]);
    });

    it('keeps crossing attack precedence when a partial release starts before the pass', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            fadeInEndTime: null,
            fadeOut: { endTime: 6, duration: 2.5, startGain: 0.9, endGain: 0.1 },
            crossingHasPartialFade: true,
            crossingFades: { fadeIn: { startTime: 3, endTime: 5, startGain: 0.2, endGain: 0.8 } },
            microFadeIn: false,
            microFadeOut: false,
        });
        expect(result.events).toEqual([
            { kind: 'set', gain: expect.closeTo(0.5, 10), time: 4 },
            { kind: 'linear', gain: 0.8, time: 5 },
            { kind: 'set', gain: expect.closeTo(0.42, 10), time: 5 },
            { kind: 'linear', gain: 0.1, time: 6 },
        ]);
    });

    it('does not cut off a partial crossing attack at the true tail', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            fadeInEndTime: null,
            fadeOut: null,
            crossingHasPartialFade: true,
            crossingFades: { fadeIn: { startTime: 3, endTime: 6, startGain: 0.2, endGain: 0.8 } },
            microFadeIn: false,
            microFadeOut: true,
        });
        expect(result.events).toEqual([
            { kind: 'set', gain: expect.closeTo(0.4, 10), time: 4 },
            { kind: 'linear', gain: 0.8, time: 6 },
        ]);
    });

    it('reaches the exact release endpoint only at the true final pass', () => {
        const crossingFades = {
            fadeOut: { startTime: 4, endTime: 6, startGain: 1, endGain: 0 },
        };
        const roundedEnd = 6 - 5e-10;
        const last = { ...first, playDuration: roundedEnd - first.soundStartTime };
        const final = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            last,
            crossingFades,
            isLastIteration: true,
        });
        expect(final.events.at(-1)).toEqual({ kind: 'linear', gain: 0, time: 6 });

        const earlierPass = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            last,
            crossingFades,
            isLastIteration: false,
        });
        expect(earlierPass.events.at(-1)?.time).toBe(roundedEnd);
        expect(earlierPass.events.at(-1)!.gain).toBeGreaterThan(0);

        const cut = { ...first, playDuration: 1.9 };
        const cropped = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            last: cut,
            crossingFades,
            isLastIteration: true,
        });
        expect(cropped.events.at(-1)?.time).toBe(5.9);
        expect(cropped.events.at(-1)!.gain).toBeGreaterThan(0);
    });

    it('uses one ordered programme for the zero attack and its gained release', () => {
        expect(projectAudioClipFadeSchedule(programme)).toEqual({
            initialGain: 0,
            events: [
                { kind: 'set', gain: 0, time: 4 },
                { kind: 'linear', gain: 0.25, time: 4.003 },
                { kind: 'set', gain: 0.25, time: 5.997 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('retains drawn progress and a drawn outgoing span', () => {
        expect(
            projectAudioClipFadeSchedule({
                ...programme,
                now: 4.5,
                fadeInEndTime: 5,
                fadeOut: { endTime: 6, duration: 0.5 },
            })
        ).toEqual({
            initialGain: 0.125,
            events: [
                { kind: 'set', gain: 0.125, time: 4.5 },
                { kind: 'linear', gain: 0.25, time: 5 },
                { kind: 'set', gain: 0.25, time: 5.5 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('sets the drawn release no earlier than the attack ends when both fades fill half the clip', () => {
        const segment = { ...first, soundStartTime: 274 / 48_000, audibleStartTime: 274 / 48_000 };
        const clip = { ...segment, playDuration: 4_862 / 48_000 };
        const endTime = clip.soundStartTime + clip.playDuration;

        const { events } = projectAudioClipFadeSchedule({
            ...programme,
            first: clip,
            last: clip,
            fadeInEndTime: endTime,
            fadeOut: { endTime, duration: clip.playDuration },
        });

        const [, attackEnd, releaseStart] = events;
        expect(attackEnd!.kind).toBe('linear');
        expect(releaseStart!.kind).toBe('set');
        expect(releaseStart!.time).toBeGreaterThanOrEqual(attackEnd!.time);
    });

    it('keeps the plateau after an elapsed drawn attack without preroll', () => {
        const result = projectAudioClipFadeSchedule({ ...programme, now: 5.5, fadeInEndTime: 5 });
        expect(result.initialGain).toBe(0.25);
        expect(result.events[0]).toEqual({ kind: 'set', gain: 0.25, time: 5.5 });
    });

    it('micro-fades a drawn attack elapsed inside negative-entry preroll', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            first: { ...first, soundStartTime: 5, preRollSeconds: 1 },
            now: 5.5,
            fadeInEndTime: 4.5,
        });
        expect(result.initialGain).toBe(0);
        expect(result.events.slice(0, 2)).toEqual([
            { kind: 'set', gain: 0, time: 5.5 },
            { kind: 'linear', gain: 0.25, time: 5.503 },
        ]);
    });

    it('preserves the nonzero initial level on an interior clip-loop pass', () => {
        expect(projectAudioClipFadeSchedule({ ...programme, microFadeIn: false, microFadeOut: false })).toEqual({
            initialGain: 0.25,
            events: [{ kind: 'set', gain: 0.25, time: 4 }],
        });
    });

    it('lets the later equal-time plateau win for a legal two millisecond source', () => {
        const segment = { ...first, playDuration: 0.002 };
        expect(projectAudioClipFadeSchedule({ ...programme, first: segment, last: segment })).toEqual({
            initialGain: 0.25,
            events: [
                { kind: 'set', gain: 0, time: 4 },
                { kind: 'linear', gain: 0.25, time: 4.003 },
                { kind: 'set', gain: 0.25, time: 4 },
                { kind: 'linear', gain: 0, time: 4.002 },
            ],
        });
    });

    it('keeps the same-time outgoing plateau on a late final two millisecond join', () => {
        const result = projectAudioClipFadeSchedule({ ...programme, now: 5.998 });
        expect(result.initialGain).toBe(0.25);
        expect(result.events[2]).toEqual({ kind: 'set', gain: 0.25, time: 5.998 });
    });

    it('spans both shared source segments without restarting the attack', () => {
        const result = projectAudioClipFadeSchedule({ ...programme, last: { ...first, soundStartTime: 6 } });
        expect(result.events).toEqual([
            { kind: 'set', gain: 0, time: 4 },
            { kind: 'linear', gain: 0.25, time: 4.003 },
            { kind: 'set', gain: 0.25, time: 7.997 },
            { kind: 'linear', gain: 0, time: 8 },
        ]);
    });

    it('starts a partial fade-out piece immediately at fadeOut.startGain without a 0 micro-fade-in', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            microFadeIn: false,
            fadeOut: { endTime: 6, duration: 2, startGain: 0.5, endGain: 0 },
        });

        expect(result).toEqual({
            initialGain: 0.125,
            events: [
                { kind: 'set', gain: 0.125, time: 4 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('interpolates mid-clip seek inside a partial fade-out', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            now: 5,
            microFadeIn: false,
            fadeOut: { endTime: 6, duration: 2, startGain: 0.5, endGain: 0 },
        });

        expect(result).toEqual({
            initialGain: 0.0625,
            events: [
                { kind: 'set', gain: 0.0625, time: 5 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('keeps a partial fade-in end gain and allows it to exceed half the clip duration', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            microFadeOut: false,
            fadeInEndTime: 6,
            fadeIn: { startGain: 0, endGain: 0.6 },
        });

        expect(result).toEqual({
            initialGain: 0,
            events: [
                { kind: 'set', gain: 0, time: 4 },
                { kind: 'linear', gain: 0.15, time: 6 },
            ],
        });
    });

    it('does not emit a stray 3 ms micro-fade-in when a partial fade-out starts at soundStartTime with +1e-15 overshoot', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            microFadeIn: true,
            fadeOut: { endTime: 6, duration: 2 - 1e-15, startGain: 1, endGain: 0 },
        });

        expect(result).toEqual({
            initialGain: 0.25,
            events: [
                { kind: 'set', gain: 0.25, time: 4 + 1e-15 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('does not emit a colliding trailing micro-fade-out when a partial fade-in ends at the clip end', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            microFadeOut: true,
            fadeInEndTime: 6,
            fadeIn: { startGain: 0, endGain: 1 },
        });

        expect(result).toEqual({
            initialGain: 0,
            events: [
                { kind: 'set', gain: 0, time: 4 },
                { kind: 'linear', gain: 0.25, time: 6 },
            ],
        });
    });

    it('still half-clamps a non-partial full-length fade-in and emits the trailing micro-fade-out', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            microFadeOut: true,
            fadeInEndTime: 6,
            fadeOut: null,
        });

        expect(result).toEqual({
            initialGain: 0,
            events: [
                { kind: 'set', gain: 0, time: 4 },
                { kind: 'linear', gain: 0.25, time: 5 },
                { kind: 'set', gain: 0.25, time: 5.997 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('uses fadeIn.endGain as the trailing micro-fade-out plateau on an extended partial fade-in piece', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            microFadeOut: true,
            fadeInEndTime: 5,
            fadeIn: { startGain: 0, endGain: 0.5 },
            fadeOut: null,
        });

        expect(result).toEqual({
            initialGain: 0,
            events: [
                { kind: 'set', gain: 0, time: 4 },
                { kind: 'linear', gain: 0.125, time: 5 },
                { kind: 'set', gain: 0.125, time: 5.997 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('uses fadeOut.startGain as the head plateau and micro-fade-in target on an extended partial fade-out piece', () => {
        const withMicroFade = projectAudioClipFadeSchedule({
            ...programme,
            microFadeIn: true,
            fadeInEndTime: null,
            fadeOut: { endTime: 6, duration: 1, startGain: 0.5, endGain: 0 },
        });

        expect(withMicroFade).toEqual({
            initialGain: 0,
            events: [
                { kind: 'set', gain: 0, time: 4 },
                { kind: 'linear', gain: 0.125, time: 4.003 },
                { kind: 'set', gain: 0.125, time: 5 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });

        const withoutMicroFade = projectAudioClipFadeSchedule({
            ...programme,
            microFadeIn: false,
            fadeInEndTime: null,
            fadeOut: { endTime: 6, duration: 1, startGain: 0.5, endGain: 0 },
        });

        expect(withoutMicroFade).toEqual({
            initialGain: 0.125,
            events: [
                { kind: 'set', gain: 0.125, time: 4 },
                { kind: 'set', gain: 0.125, time: 5 },
                { kind: 'linear', gain: 0, time: 6 },
            ],
        });
    });

    it('interpolates partial fade-in slope when playDuration is shorter than fadeInEndTime - soundStartTime', () => {
        const truncated = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            first: { soundStartTime: 4, playDuration: 2, audibleStartTime: 4, preRollSeconds: 0 },
            last: { soundStartTime: 4, playDuration: 2, audibleStartTime: 4, preRollSeconds: 0 },
            microFadeOut: false,
            fadeInEndTime: 8,
            fadeIn: { startGain: 0.2, endGain: 1 },
            fadeOut: null,
        });

        expect(truncated.initialGain).toBeCloseTo(0.2, 10);
        expect(truncated.events).toHaveLength(2);
        expect(truncated.events[0]).toEqual({ kind: 'set', gain: 0.2, time: 4 });
        expect(truncated.events[1]?.kind).toBe('linear');
        expect(truncated.events[1]?.gain).toBeCloseTo(0.6, 10);
        expect(truncated.events[1]?.time).toBe(6);

        const midRamp = projectAudioClipFadeSchedule({
            ...programme,
            clipGain: 1,
            now: 5,
            first: { soundStartTime: 4, playDuration: 2, audibleStartTime: 4, preRollSeconds: 0 },
            last: { soundStartTime: 4, playDuration: 2, audibleStartTime: 4, preRollSeconds: 0 },
            microFadeOut: false,
            fadeInEndTime: 8,
            fadeIn: { startGain: 0.2, endGain: 1 },
            fadeOut: null,
        });

        expect(midRamp.initialGain).toBeCloseTo(0.4, 10);
        expect(midRamp.events).toHaveLength(2);
        expect(midRamp.events[0]?.kind).toBe('set');
        expect(midRamp.events[0]?.gain).toBeCloseTo(0.4, 10);
        expect(midRamp.events[0]?.time).toBe(5);
        expect(midRamp.events[1]?.kind).toBe('linear');
        expect(midRamp.events[1]?.gain).toBeCloseTo(0.6, 10);
        expect(midRamp.events[1]?.time).toBe(6);
    });

    it('ramps pre-rolled starts past a partial fade-in end to fadeIn.endGain * clipGain', () => {
        const result = projectAudioClipFadeSchedule({
            ...programme,
            first: { soundStartTime: 4, playDuration: 2, audibleStartTime: 5.5, preRollSeconds: 1.5 },
            last: { soundStartTime: 4, playDuration: 2, audibleStartTime: 5.5, preRollSeconds: 1.5 },
            microFadeOut: false,
            fadeInEndTime: 5,
            fadeIn: { startGain: 0, endGain: 0.5 },
            fadeOut: null,
        });

        expect(result).toEqual({
            initialGain: 0,
            events: [
                { kind: 'set', gain: 0, time: 5.5 },
                { kind: 'linear', gain: 0.125, time: 5.503 },
            ],
        });
    });
});
