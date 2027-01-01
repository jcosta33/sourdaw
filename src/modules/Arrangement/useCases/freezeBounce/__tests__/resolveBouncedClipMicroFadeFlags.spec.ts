import { describe, expect, it } from 'vitest';

import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { type Clip } from '../../../models/Track';
import { hasRightEdgeMicroFadeOrSilence } from '../hasRightEdgeMicroFadeOrSilence';
import { resolveBouncedClipMicroFadeFlags } from '../resolveBouncedClipMicroFadeFlags';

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

function makeStereoBuffer(left: number[], right: number[], sampleRate = 48000): AudioBuffer {
    const channels = [Float32Array.from(left), Float32Array.from(right)];
    return {
        sampleRate,
        length: channels[0]!.length,
        duration: channels[0]!.length / sampleRate,
        numberOfChannels: 2,
        getChannelData: (index: number) => channels[index]!,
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
    const fadeFrames = Math.max(1, Math.floor(MICRO_FADE_SECONDS * sampleRate));
    return Array.from({ length }, (_, index) => {
        const framesLeft = length - index;
        if (framesLeft <= fadeFrames) {
            return framesLeft / fadeFrames;
        }
        return 1;
    });
}

describe('resolveBouncedClipMicroFadeFlags', () => {
    it('treats frame 0 <= 1e-4 as silent and > 1e-4 as non-silent', () => {
        const midiClips = [makeClip({ startBeat: 4, endBeat: 8, type: 'midi' })];
        expect(
            resolveBouncedClipMicroFadeFlags({
                clips: midiClips,
                startBeat: 4,
                endBeat: 8,
                renderedBuffer: makeBuffer([1e-4, 0.5, 0.5, 0]),
                hasPreEdgeSound: true,
            }).skipMicroFadeIn
        ).toBe(true);
        expect(
            Object.hasOwn(
                resolveBouncedClipMicroFadeFlags({
                    clips: midiClips,
                    startBeat: 4,
                    endBeat: 8,
                    renderedBuffer: makeBuffer([2e-4, 0.5, 0.5, 0]),
                    hasPreEdgeSound: true,
                }),
                'skipMicroFadeIn'
            )
        ).toBe(false);
    });

    it.each([44100, 48000, 96000])(
        'sets both flags at %i Hz when an audio clip meets both edges with a 3 ms linear fade-out',
        (sampleRate) => {
            const flags = resolveBouncedClipMicroFadeFlags({
                clips: [makeClip({ startBeat: 4, endBeat: 8, type: 'audio' })],
                startBeat: 4,
                endBeat: 8,
                renderedBuffer: makeBuffer(makeFadedEndSamples(sampleRate), sampleRate),
                hasPreEdgeSound: false,
            });
            expect(flags).toEqual({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        }
    );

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

    it('sets skipMicroFadeIn when adjacent audio ends at startBeat with a 3 ms fade-out residual, and omits it otherwise', () => {
        const adjacentClips = [
            makeClip({ id: 'a1', startBeat: 0, endBeat: 4, type: 'audio' }),
            makeClip({ id: 'm1', startBeat: 4, endBeat: 8, type: 'midi' }),
        ];
        expect(
            resolveBouncedClipMicroFadeFlags({
                clips: adjacentClips,
                startBeat: 4,
                endBeat: 8,
                renderedBuffer: makeBuffer([0.5, 0.5, 0.5, 0]),
                hasPreEdgeSound: true,
                preEdgeMatchesMicroFadeOut: true,
            })
        ).toEqual({ skipMicroFadeIn: true, skipMicroFadeOut: true });

        expect(
            resolveBouncedClipMicroFadeFlags({
                clips: adjacentClips,
                startBeat: 4,
                endBeat: 8,
                renderedBuffer: makeBuffer([0.5, 0.5, 0.5, 0]),
                hasPreEdgeSound: true,
                preEdgeMatchesMicroFadeOut: false,
            })
        ).toEqual({ skipMicroFadeOut: true });
    });

    it('rejects stereo imbalance where L fades out and R hard-stops at -41 dBFS', () => {
        const left = makeFadedEndSamples(48000, 500);
        const right = Array.from({ length: 500 }, () => 0.009);
        expect(hasRightEdgeMicroFadeOrSilence(makeStereoBuffer(left, right, 48000), true)).toBe(false);
    });

    it('rejects a loud transient 8 ms before an unfaded -41 dBFS hard stop', () => {
        const sampleRate = 48000;
        const length = 1000;
        const samples = Array.from({ length }, () => 0.009);
        const transientFrame = length - Math.floor(sampleRate * 0.008);
        samples[transientFrame] = 1.0;
        expect(hasRightEdgeMicroFadeOrSilence(makeBuffer(samples, sampleRate), true)).toBe(false);
    });

    it('hasRightEdgeMicroFadeOrSilence returns false when tail rings out without an audio clip ending at endBeat', () => {
        const fadedSamples = makeFadedEndSamples();
        expect(hasRightEdgeMicroFadeOrSilence(makeBuffer(fadedSamples), true)).toBe(true);
        expect(hasRightEdgeMicroFadeOrSilence(makeBuffer(fadedSamples), false)).toBe(false);
        expect(hasRightEdgeMicroFadeOrSilence(makeBuffer([0.5, 0.5, 0.5]), true)).toBe(false);
    });
});
