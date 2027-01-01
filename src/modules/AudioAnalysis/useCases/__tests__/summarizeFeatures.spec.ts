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

function silentBuffer(sampleRate: number): { sampleRate: number; getChannelData: () => Float32Array } {
    return { sampleRate, getChannelData: () => new Float32Array(sampleRate) };
}

function partialSilenceBuffer(sampleRate: number): { sampleRate: number; getChannelData: () => Float32Array } {
    const length = sampleRate; // 1 second
    const half = Math.floor(length / 2);
    const data = new Float32Array(length);
    for (let index = half; index < length; index++) {
        data[index] = Math.sin((2 * Math.PI * 440 * index) / sampleRate);
    }
    return { sampleRate, getChannelData: () => data };
}

const tone44k = toneBuffer(SAMPLE_RATE);
const silent44k = silentBuffer(SAMPLE_RATE);
const partialSilence44k = partialSilenceBuffer(SAMPLE_RATE);

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: vi.fn(({ bufferId }: { bufferId: string }) => {
        if (bufferId === 'tone44k') {
            return tone44k;
        }
        if (bufferId === 'silent44k') {
            return silent44k;
        }
        if (bufferId === 'partialSilence44k') {
            return partialSilence44k;
        }
        return null;
    }),
}));

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { extractFeatures } from '../audioFeatures';
import { summarizeFeatures } from '../summarizeFeatures';

describe('summarizeFeatures', () => {
    beforeEach(() => {
        vi.mocked(getCachedAudioBuffer).mockClear();
    });

    it('returns null when the buffer is missing', () => {
        expect(summarizeFeatures('missing')).toBeNull();
        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'missing' });
    });

    it('averages each chroma bin by summing then dividing once', () => {
        // The average must equal a reference that sums raw per-frame chroma and
        // divides by frame count once, avoiding accumulated floating-point drift.
        const frames = extractFeatures('tone44k');
        expect(frames.length).toBeGreaterThan(1);

        const node = frames.length;
        const reference = Array.from({ length: 12 }, (_unused, bin) => {
            let sum = 0;
            for (const frame of frames) {
                sum += frame.chroma[bin] ?? 0;
            }
            return sum / node;
        });

        const summary = summarizeFeatures('tone44k');
        expect(summary).not.toBeNull();
        expect(summary?.chromaProfile).toEqual(reference);
        expect(getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'tone44k' });
    });

    it('keeps zero RMS and NaN spectral descriptors for silent audio', () => {
        const summary = summarizeFeatures('silent44k');
        expect(summary).not.toBeNull();
        expect(summary?.avgRms).toBe(0);
        expect(summary?.peakRms).toBe(0);
        expect(Number.isNaN(summary?.avgSpectralCentroid)).toBe(true);
        expect(Number.isNaN(summary?.avgSpectralFlatness)).toBe(true);
    });

    it('averages only finite spectral descriptors when part of the buffer is silent', () => {
        const frames = extractFeatures('partialSilence44k');
        const finiteCentroids = frames.map((frame) => frame.spectralCentroid).filter(Number.isFinite);
        const finiteFlatness = frames.map((frame) => frame.spectralFlatness).filter(Number.isFinite);
        const expectedCentroid = finiteCentroids.reduce((sum, value) => sum + value, 0) / finiteCentroids.length;
        const expectedFlatness = finiteFlatness.reduce((sum, value) => sum + value, 0) / finiteFlatness.length;

        const toneSummary = summarizeFeatures('tone44k');
        const summary = summarizeFeatures('partialSilence44k');

        expect(toneSummary).not.toBeNull();
        expect(summary).not.toBeNull();
        expect(summary!.avgRms).toBeGreaterThan(0);
        expect(summary!.avgRms).toBeLessThan(toneSummary!.avgRms);
        expect(Number.isFinite(summary!.avgSpectralCentroid)).toBe(true);
        expect(Number.isFinite(summary!.avgSpectralFlatness)).toBe(true);
        expect(summary!.avgSpectralCentroid).toBe(expectedCentroid);
        expect(summary!.avgSpectralFlatness).toBe(expectedFlatness);
    });
});
