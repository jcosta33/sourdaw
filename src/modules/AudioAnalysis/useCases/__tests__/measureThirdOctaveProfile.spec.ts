import { describe, expect, it } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { measureRenderSpectrum } from '../../services/agentObjectiveAnalysis/measureRenderSpectrum';
import { measureThirdOctaveProfile } from '../measureThirdOctaveProfile';

const SAMPLE_RATE = 48000;

function makeBuffer(channels: readonly Float32Array[], sampleRate = SAMPLE_RATE): AudioBuffer {
    const length = channels[0]?.length ?? 0;
    const buffer = MockAudioBuffer.create(channels.length, length, sampleRate);
    for (const [index, samples] of channels.entries()) {
        buffer.getChannelData(index).set(samples);
    }
    return buffer;
}

function sineChannel(frequencyHz: number, length: number, amplitude = 0.5, sampleRate = SAMPLE_RATE): Float32Array {
    const samples = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        samples[i] = amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate);
    }
    return samples;
}

function assertFiniteJsonSerializable(value: unknown): void {
    const json = JSON.stringify(value);
    expect(json).not.toContain('NaN');
    expect(json).not.toContain('Infinity');
    expect(JSON.parse(json)).toEqual(value);
}

describe('measureThirdOctaveProfile', () => {
    it('distinguishes 35 Hz from 55 Hz sub-bass tones with 8192-point FFT resolution', () => {
        const length = SAMPLE_RATE; // 1 second
        const tone35 = sineChannel(35, length, 0.5);
        const tone55 = sineChannel(55, length, 0.5);

        const profile35 = measureThirdOctaveProfile(makeBuffer([tone35]));
        const profile55 = measureThirdOctaveProfile(makeBuffer([tone55]));

        expect(profile35.silent).toBe(false);
        expect(profile55.silent).toBe(false);
        expect(profile35.fftSize).toBe(8192);
        expect(profile35.peakBandHz).toBe(31.5);
        expect(profile55.peakBandHz).toBe(50);

        const spec35 = measureRenderSpectrum({ channels: [tone35], length, sampleRate: SAMPLE_RATE });
        const spec55 = measureRenderSpectrum({ channels: [tone55], length, sampleRate: SAMPLE_RATE });
        expect(spec35).not.toBeNull();
        expect(spec55).not.toBeNull();
        expect(spec55!.centroidHz - spec35!.centroidHz).toBeGreaterThan(15);
    });

    it('peaks in the exact ISO 1/3-octave bands for 100 Hz, 1 kHz, and 8 kHz pure tones with Parseval dBFS accuracy', () => {
        const length = SAMPLE_RATE;
        for (const freqHz of [100, 1000, 8000]) {
            const profile = measureThirdOctaveProfile(makeBuffer([sineChannel(freqHz, length, 0.5)]));
            expect(profile.silent).toBe(false);
            expect(profile.bands).toHaveLength(29);
            expect(profile.peakBandHz).toBe(freqHz);

            const peakBand = profile.bands.find((band) => band.centerHz === freqHz);
            expect(peakBand).toBeDefined();
            expect(peakBand!.relativeEnergy).toBeGreaterThan(0.8);
            // amplitude 0.5 sine -> mean-square 0.125 -> -9.03 dBFS
            expect(peakBand!.levelDbfs).toBeGreaterThan(-9.53);
            expect(peakBand!.levelDbfs).toBeLessThan(-8.53);

            const sumRelative = profile.bands.reduce((sum, band) => sum + band.relativeEnergy, 0);
            expect(sumRelative).toBeCloseTo(1, 5);
        }
    });

    it('preserves total band power across adjacent band boundaries (14,140 Hz and 11,180 Hz) with zero gaps or double-counting', () => {
        const length = SAMPLE_RATE;
        for (const freqHz of [14140, 11180]) {
            const profile = measureThirdOctaveProfile(makeBuffer([sineChannel(freqHz, length, 0.5)]));
            const totalPower = profile.bands.reduce((sum, band) => sum + 10 ** (band.levelDbfs / 10), 0);
            const totalDbfs = 10 * Math.log10(totalPower);
            expect(totalDbfs).toBeGreaterThan(-10.03);
            expect(totalDbfs).toBeLessThan(-8.03);
        }
    });

    it('samples narrow low-frequency bands (40 Hz at 96 kHz) via nearest-bin fallback instead of dropping them', () => {
        const sr96 = 96000;
        const profile = measureThirdOctaveProfile(makeBuffer([sineChannel(40, sr96, 0.5, sr96)], sr96));
        expect(profile.silent).toBe(false);
        expect([31.5, 40]).toContain(profile.peakBandHz);
        const band40 = profile.bands.find((band) => band.centerHz === 40);
        expect(band40!.levelDbfs).toBeGreaterThan(-20);
    });

    it('does not amplify a 4-sample trailing impulse in measureRenderSpectrum', () => {
        const baseLength = 49152;
        const length = baseLength + 4;
        const channel = new Float32Array(length);
        for (let i = 0; i < baseLength; i++) {
            channel[i] = 0.1 * Math.sin((2 * Math.PI * 1000 * i) / SAMPLE_RATE);
        }
        channel[baseLength] = 0;
        channel[baseLength + 1] = 0.9;
        channel[baseLength + 2] = -0.9;
        channel[baseLength + 3] = 0;

        const spectrum = measureRenderSpectrum({ channels: [channel], length, sampleRate: SAMPLE_RATE });
        expect(spectrum).not.toBeNull();
        expect(spectrum!.rolloffHz).toBeLessThan(1500);
    });

    it('falls back to boundary centroid when interior tonal amplitude is negligible compared to a trailing impulse', () => {
        const channel = new Float32Array(49156);
        channel.fill(0.1);
        channel[0] = 0.1 + 1e-6;
        channel[49153] = 0.9;
        channel[49154] = -0.9;

        const spectrum = measureRenderSpectrum({
            channels: [channel],
            length: channel.length,
            sampleRate: SAMPLE_RATE,
        });
        expect(spectrum).not.toBeNull();
        expect(spectrum!.centroidHz).toBeGreaterThan(5000);
    });

    it('reports negative tilt for warm/low-heavy spectra, positive tilt for bright spectra, and higher flatness for broadband noise than pure tones', () => {
        const length = SAMPLE_RATE;
        const warm = new Float32Array(length);
        const bright = new Float32Array(length);
        const noise = new Float32Array(length);

        let seed = 123456789;
        const nextRand = () => {
            seed = (1664525 * seed + 1013904223) >>> 0;
            return (seed / 0xffffffff) * 2 - 1;
        };

        for (let i = 0; i < length; i++) {
            const t = i / SAMPLE_RATE;
            warm[i] =
                0.6 * Math.sin(2 * Math.PI * 100 * t) +
                0.15 * Math.sin(2 * Math.PI * 1000 * t) +
                0.03 * Math.sin(2 * Math.PI * 8000 * t);
            bright[i] =
                0.03 * Math.sin(2 * Math.PI * 100 * t) +
                0.15 * Math.sin(2 * Math.PI * 1000 * t) +
                0.6 * Math.sin(2 * Math.PI * 8000 * t);
            noise[i] = 0.4 * nextRand();
        }

        const warmProfile = measureThirdOctaveProfile(makeBuffer([warm]));
        const brightProfile = measureThirdOctaveProfile(makeBuffer([bright]));
        const toneProfile = measureThirdOctaveProfile(makeBuffer([sineChannel(1000, length, 0.5)]));
        const noiseProfile = measureThirdOctaveProfile(makeBuffer([noise]));

        expect(warmProfile.spectralTiltDbPerOctave).toBeLessThan(0);
        expect(brightProfile.spectralTiltDbPerOctave).toBeGreaterThan(0);
        expect(noiseProfile.spectralFlatness).toBeGreaterThan(toneProfile.spectralFlatness);
        expect(toneProfile.spectralFlatness).toBeLessThan(0.1);
    });

    it('handles silence, ultra-short buffers, empty buffers, and non-finite samples with finite JSON-serializable output', () => {
        const silent = measureThirdOctaveProfile(makeBuffer([new Float32Array(4096)]));
        expect(silent.silent).toBe(true);
        expect(silent.peakBandHz).toBeNull();
        expect(silent.spectralTiltDbPerOctave).toBe(0);
        expect(silent.spectralFlatness).toBe(0);
        expect(silent.bands.every((b) => b.levelDbfs === -120 && b.relativeEnergy === 0)).toBe(true);
        assertFiniteJsonSerializable(silent);

        const empty = measureThirdOctaveProfile(makeBuffer([new Float32Array(0)]));
        expect(empty.silent).toBe(true);
        assertFiniteJsonSerializable(empty);

        const short64 = measureThirdOctaveProfile(makeBuffer([sineChannel(1000, 64, 0.5)]));
        expect(short64.silent).toBe(false);
        assertFiniteJsonSerializable(short64);

        const short512 = measureThirdOctaveProfile(makeBuffer([sineChannel(1000, 512, 0.5)]));
        expect(short512.silent).toBe(false);
        expect(short512.peakBandHz).toBe(1000);
        const short512Band = short512.bands.find((b) => b.centerHz === 1000);
        expect(short512Band!.levelDbfs).toBeGreaterThan(-9.53);
        expect(short512Band!.levelDbfs).toBeLessThan(-8.53);
        assertFiniteJsonSerializable(short512);

        const corrupt = sineChannel(1000, 4096, 0.5);
        corrupt[10] = Number.NaN;
        corrupt[20] = Number.POSITIVE_INFINITY;
        corrupt[30] = Number.NEGATIVE_INFINITY;
        const corruptProfile = measureThirdOctaveProfile(makeBuffer([corrupt]));
        expect(corruptProfile.silent).toBe(false);
        expect(corruptProfile.peakBandHz).toBe(1000);
        assertFiniteJsonSerializable(corruptProfile);
    });
});
