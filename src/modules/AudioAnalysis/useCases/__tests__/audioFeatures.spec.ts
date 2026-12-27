import Meyda from 'meyda';
import { beforeEach, describe, it, expect, vi } from 'vitest';

const SAMPLE_RATE = 44100;

/** A pure 440 Hz tone — real Meyda DSP runs against this in the happy paths. */
function toneBuffer(sampleRate: number): { sampleRate: number; getChannelData: () => Float32Array } {
    const length = sampleRate; // 1 second
    const data = new Float32Array(length);
    for (let index = 0; index < length; index++) {
        data[index] = Math.sin((2 * Math.PI * 440 * index) / sampleRate);
    }
    return { sampleRate, getChannelData: () => data };
}

const silent48k = {
    sampleRate: 48000,
    getChannelData: () => new Float32Array(48000),
};

const tone44k = toneBuffer(SAMPLE_RATE);
const tone48k = toneBuffer(48000);

// Mock the AudioEngine-owned cache-read boundary while leaving Meyda real.
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: vi.fn(({ bufferId }: { bufferId: string }) => {
        if (bufferId === 'tone44k') {
            return tone44k;
        }
        if (bufferId === 'tone48k') {
            return tone48k;
        }
        if (bufferId === 'silent48k') {
            return silent48k;
        }
        return null;
    }),
}));

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { extractFeatures } from '../audioFeatures';
import { summarizeFeatures } from '../summarizeFeatures';

describe('audioFeatures', () => {
    beforeEach(() => {
        vi.mocked(getCachedAudioBuffer).mockClear();
    });

    it('extractFeatures returns an empty array when the buffer is missing', () => {
        expect(extractFeatures('missing')).toEqual([]);
        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'missing' });
    });

    it('extractFeatures produces frames for a real tone', () => {
        const frames = extractFeatures('tone44k');
        expect(frames.length).toBeGreaterThan(0);
        expect(frames[0]?.chroma.length).toBe(12);
        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'tone44k' });
    });

    it('restores Meyda global config after extraction (reentrancy)', () => {
        // Fix 3: extractFeatures writes Meyda.sampleRate/bufferSize to run, but
        // must leave the module singleton exactly as it found it so a later
        // caller is not silently reconfigured to this call's sample rate.
        const sentinelSampleRate = 12345;
        const sentinelBufferSize = 256;
        Meyda.sampleRate = sentinelSampleRate;
        Meyda.bufferSize = sentinelBufferSize;

        const frames = extractFeatures('tone48k', { bufferSize: 1024 });
        expect(frames.length).toBeGreaterThan(0);

        expect(Meyda.sampleRate).toBe(sentinelSampleRate);
        expect(Meyda.bufferSize).toBe(sentinelBufferSize);
    });

    it('accepts a non-power-of-two bufferSize by rounding it up', () => {
        // Fix 4: Meyda.extract throws ("Buffer size must be a power of 2") when
        // the window length is not a power of two. A bufferSize of 1500 must be
        // rounded up (to 2048) so extraction still yields frames instead of
        // throwing.
        expect(() => extractFeatures('tone44k', { bufferSize: 1500 })).not.toThrow();
        const frames = extractFeatures('tone44k', { bufferSize: 1500 });
        expect(frames.length).toBeGreaterThan(0);
        expect(frames[0]?.chroma.length).toBe(12);
    });

    it('expresses frame spectralCentroid in Hz independent of sample rate', () => {
        // Meyda returns a bin index (440 / (sampleRate / bufferSize) bins). At
        // 2048 samples a bin spans ~21.5 Hz at 44.1 kHz and ~23.4 Hz at 48 kHz;
        // spectral leakage of a pure tone may shift the centroid within a bin.
        const cases = [
            { bufferId: 'tone44k', sampleRate: SAMPLE_RATE },
            { bufferId: 'tone48k', sampleRate: 48000 },
        ];
        for (const { bufferId, sampleRate } of cases) {
            const bufferSize = 2048;
            const binWidthHz = sampleRate / bufferSize;
            const frames = extractFeatures(bufferId, { bufferSize });
            expect(frames.length).toBeGreaterThan(0);
            for (const frame of frames) {
                expect(Number.isFinite(frame.spectralCentroid)).toBe(true);
                expect(Math.abs(frame.spectralCentroid - 440)).toBeLessThan(binWidthHz / 2);
            }
        }
    });

    it('keeps silent frames non-finite instead of fabricating a Hz centroid', () => {
        const frames = extractFeatures('silent48k', { bufferSize: 2048 });
        expect(frames.length).toBeGreaterThan(0);
        for (const frame of frames) {
            expect(Number.isNaN(frame.spectralCentroid)).toBe(true);
        }
    });

    it('summarizes a 440 Hz tone with avgSpectralCentroid near 440 Hz', () => {
        const summary = summarizeFeatures('tone48k', { bufferSize: 2048 });
        expect(summary).not.toBeNull();
        expect(Number.isFinite(summary!.avgSpectralCentroid)).toBe(true);
        expect(Math.abs(summary!.avgSpectralCentroid - 440)).toBeLessThan(48000 / 2048 / 2);
    });
});
