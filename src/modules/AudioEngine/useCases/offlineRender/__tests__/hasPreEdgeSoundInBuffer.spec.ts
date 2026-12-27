import { describe, expect, it } from 'vitest';

import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { inspectRenderedPreEdge } from '../hasPreEdgeSoundInBuffer';

function makeMultiChannelBuffer(channels: number[][], sampleRate = 48000): AudioBuffer {
    const floatChannels = channels.map((samples) => Float32Array.from(samples));
    return {
        sampleRate,
        length: floatChannels[0]?.length ?? 0,
        duration: (floatChannels[0]?.length ?? 0) / sampleRate,
        numberOfChannels: floatChannels.length,
        getChannelData: (index: number) => floatChannels[index]!,
    } as unknown as AudioBuffer;
}

function makeLinearFadeOut(sampleRate: number, leadFrames = 100): number[] {
    const fadeFrames = Math.max(1, Math.floor(sampleRate * MICRO_FADE_SECONDS));
    const samples = Array.from({ length: leadFrames }, () => 1);
    for (let i = 0; i < fadeFrames; i++) {
        samples.push((fadeFrames - i) / fadeFrames);
    }
    return samples;
}

describe('inspectRenderedPreEdge', () => {
    it('reports no pre-edge sound when cropStartFrame is 0 or frames before it are silent', () => {
        const buffer = makeMultiChannelBuffer([[0.5, 0.5, 0, 0, 0.5]]);
        expect(inspectRenderedPreEdge(buffer, 0)).toEqual({
            hasPreEdgeSound: false,
            preEdgeMatchesMicroFadeOut: false,
        });
        expect(inspectRenderedPreEdge(buffer, 4)).toEqual({
            hasPreEdgeSound: false,
            preEdgeMatchesMicroFadeOut: false,
        });
    });

    it('treats a 2-frame zero-crossing sine crossing silently as no pre-edge sound', () => {
        const buffer = makeMultiChannelBuffer([[0.5, 0, 0, 0.5]]);
        expect(inspectRenderedPreEdge(buffer, 3)).toEqual({
            hasPreEdgeSound: false,
            preEdgeMatchesMicroFadeOut: false,
        });
    });

    it.each([44100, 48000, 96000])('detects a genuine 3 ms linear fade-out residual at %i Hz', (sampleRate) => {
        const faded = makeLinearFadeOut(sampleRate, 100);
        const cropStartFrame = faded.length;
        const buffer = makeMultiChannelBuffer([[...faded, 0.8, 0.8]], sampleRate);
        expect(inspectRenderedPreEdge(buffer, cropStartFrame)).toEqual({
            hasPreEdgeSound: true,
            preEdgeMatchesMicroFadeOut: true,
        });
    });

    it('rejects a sustained reverb tail or hard stop as not matching a micro-fade-out', () => {
        const sampleRate = 48000;
        const steady = Array.from({ length: 300 }, () => 0.3);
        expect(inspectRenderedPreEdge(makeMultiChannelBuffer([steady], sampleRate), 300)).toEqual({
            hasPreEdgeSound: true,
            preEdgeMatchesMicroFadeOut: false,
        });

        const hardStopAfterTransient = [...Array.from({ length: 143 }, () => 0.009), 0.009];
        hardStopAfterTransient[0] = 1.0;
        expect(inspectRenderedPreEdge(makeMultiChannelBuffer([hardStopAfterTransient], sampleRate), 144)).toEqual({
            hasPreEdgeSound: true,
            preEdgeMatchesMicroFadeOut: false,
        });
    });
});
