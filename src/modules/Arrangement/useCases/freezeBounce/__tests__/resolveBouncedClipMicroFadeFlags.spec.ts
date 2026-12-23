import { describe, expect, it } from 'vitest';

import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { type Clip } from '../../../models/Track';
import {
    hasRightEdgeMicroFadeOrSilence,
    isAudioFrameSilent,
    resolveBouncedClipMicroFadeFlags,
} from '../resolveBouncedClipMicroFadeFlags';

function makeBuffer(samples: number[], sampleRate = 48000): AudioBuffer {
    const channel = Float32Array.from(samples);
    return {
        sampleRate,
        length: channel.length,
        duration: channel.length / sampleRate,
        numberOfChannels: 1,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

function makeClip(overrides: Partial<Clip>): Clip {
    return {
        id: 'c1',
        trackId: 't1',
        name: 'Clip',
        startBeat: 4,
        endBeat: 8,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeFadedEndSamples(sampleRate = 48000, length = 2000): number[] {
    const fadeFrames = Math.round(MICRO_FADE_SECONDS * sampleRate);
    return Array.from({ length }, (_, index) => {
        const framesLeft = length - index;
        if (framesLeft <= fadeFrames) {
            return framesLeft / fadeFrames;
        }
        return 1;
    });
}

describe('resolveBouncedClipMicroFadeFlags', () => {
    it('isAudioFrameSilent treats out-of-bounds and <= 1e-4 samples as silent', () => {
        const buffer = makeBuffer([0, 1e-4, 2e-4]);
        expect(isAudioFrameSilent(buffer, -1)).toBe(true);
        expect(isAudioFrameSilent(buffer, 3)).toBe(true);
        expect(isAudioFrameSilent(buffer, 0)).toBe(true);
        expect(isAudioFrameSilent(buffer, 1)).toBe(true);
        expect(isAudioFrameSilent(buffer, 2)).toBe(false);
    });

    it('sets both flags when an audio clip meets both edges and ends with Web Audio 3 ms linear fade residual', () => {
        const flags = resolveBouncedClipMicroFadeFlags({
            clips: [makeClip({ startBeat: 4, endBeat: 8, type: 'audio' })],
            startBeat: 4,
            endBeat: 8,
            renderedBuffer: makeBuffer(makeFadedEndSamples()),
            hasPreEdgeSound: false,
        });
        expect(flags).toEqual({ skipMicroFadeIn: true, skipMicroFadeOut: true });
    });

    it('omits both flags when an audio clip is cut through at both edges', () => {
        const flags = resolveBouncedClipMicroFadeFlags({
            clips: [makeClip({ startBeat: 2, endBeat: 10, type: 'audio' })],
            startBeat: 4,
            endBeat: 8,
            renderedBuffer: makeBuffer([0, 0.8, 0.8, 0]),
            hasPreEdgeSound: false,
        });
        expect(flags).toEqual({});
        expect(Object.hasOwn(flags, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(flags, 'skipMicroFadeOut')).toBe(false);
    });

    it('sets skipMicroFadeIn when MIDI starts after silence or at beat 0, and omits it when pre-edge sound crosses in', () => {
        const silentStart = resolveBouncedClipMicroFadeFlags({
            clips: [makeClip({ startBeat: 4, endBeat: 8, type: 'midi' })],
            startBeat: 4,
            endBeat: 8,
            renderedBuffer: makeBuffer([0.5, 0.5, 0.5, 0]),
            hasPreEdgeSound: false,
        });
        expect(silentStart).toEqual({ skipMicroFadeIn: true, skipMicroFadeOut: true });

        const sustainedIn = resolveBouncedClipMicroFadeFlags({
            clips: [makeClip({ startBeat: 0, endBeat: 8, type: 'midi' })],
            startBeat: 4,
            endBeat: 8,
            renderedBuffer: makeBuffer([0.5, 0.5, 0.5, 0.5]),
            hasPreEdgeSound: true,
        });
        expect(sustainedIn).toEqual({});
    });

    it('hasRightEdgeMicroFadeOrSilence returns false when tail rings out without an audio clip ending at endBeat', () => {
        const fadedSamples = makeFadedEndSamples();
        expect(hasRightEdgeMicroFadeOrSilence(makeBuffer(fadedSamples), true)).toBe(true);
        expect(hasRightEdgeMicroFadeOrSilence(makeBuffer(fadedSamples), false)).toBe(false);
        expect(hasRightEdgeMicroFadeOrSilence(makeBuffer([0.5, 0.5, 0.5]), true)).toBe(false);
    });
});
