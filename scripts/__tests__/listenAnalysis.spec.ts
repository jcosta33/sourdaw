import { describe, expect, it } from 'vitest';

import { measureClicks, measureDiscontinuities } from '../listening/clickMetrics.ts';
import { mixToMono } from '../listening/dsp.ts';
import { measureLevels } from '../listening/levelMetrics.ts';
import { measureLoudnessMetrics } from '../listening/loudnessMetrics.ts';
import { measureOnsets } from '../listening/onsetMetrics.ts';
import { measureClipping, measureDcOffset, measureSamplePeakDbfs } from '../listening/peakMetrics.ts';
import { measureSilence } from '../listening/silenceMetrics.ts';
import { measureStereo } from '../listening/stereoMetrics.ts';

import { filled, noise, SAMPLE_RATE, scaled, secondsToSample, sine, sum } from './helpers/listenSignals.ts';

function withImpulse(signal: Float32Array, atSeconds: number, height: number): Float32Array {
    const copy = Float32Array.from(signal);
    copy[secondsToSample(atSeconds)] = copy[secondsToSample(atSeconds)]! + height;
    return copy;
}

describe('click and discontinuity detection', () => {
    it('reports no clicks, steps or gaps in a clean sine', () => {
        const tone = sine(2, 1000, 0.5);

        expect(measureClicks([tone], tone.length, SAMPLE_RATE).count).toBe(0);
        expect(measureDiscontinuities([tone], tone.length, SAMPLE_RATE).count).toBe(0);
        expect(measureSilence([tone], tone.length, SAMPLE_RATE).count).toBe(0);
        expect(measureClipping([tone], tone.length, SAMPLE_RATE).count).toBe(0);
    });

    it('places a single-sample click at its time, channel and level', () => {
        const tone = sine(2, 440, 0.2);
        const clicked = withImpulse(tone, 1, 0.5);

        const { count, events } = measureClicks([tone, clicked], tone.length, SAMPLE_RATE);

        expect(count).toBe(1);
        expect(events[0]!.channel).toBe(1);
        expect(Math.abs(events[0]!.timeSeconds - 1)).toBeLessThan(0.001);
        // An impulse of height a leaves a second difference of 2a, here 1.0 = 0 dB.
        expect(events[0]!.magnitudeDb).toBeCloseTo(0, 0);
        expect(events[0]!.ratioDb).toBeGreaterThan(20);
    });

    it('merges detections within 5 ms and keeps separate clicks apart', () => {
        const tone = sine(2, 440, 0.2);
        const clicked = withImpulse(withImpulse(withImpulse(tone, 0.5, 0.4), 0.5015, 0.4), 1.2, 0.4);

        const { events } = measureClicks([clicked], tone.length, SAMPLE_RATE);

        expect(events.map((event) => Math.round(event.timeSeconds * 10) / 10)).toEqual([0.5, 1.2]);
    });

    it('flags a step in near-silence as a discontinuity, not a smooth onset', () => {
        const quiet = scaled(sine(2, 440, 1), 0.001);
        const stepped = filled(quiet, 1, 2, 0.3);

        const { count, events } = measureDiscontinuities([stepped], stepped.length, SAMPLE_RATE);

        expect(count).toBe(1);
        expect(Math.abs(events[0]!.timeSeconds - 1)).toBeLessThan(0.001);
        expect(events[0]!.step).toBeGreaterThan(0.29);
    });
});

describe('silence, clipping and DC', () => {
    it('finds an interior digital-silence gap and the silence either side of the program', () => {
        const tone = sine(2, 440, 0.3);
        const gapped = filled(filled(filled(tone, 0.5, 0.52, 0), 0, 0.1, 0), 1.8, 2, 0);

        const silence = measureSilence([gapped], gapped.length, SAMPLE_RATE);

        expect(silence.count).toBe(1);
        expect(Math.abs(silence.events[0]!.startSeconds - 0.5)).toBeLessThan(0.001);
        expect(Math.abs(silence.events[0]!.durationSeconds - 0.02)).toBeLessThan(0.001);
        expect(Math.abs(silence.leadingSilenceSeconds - 0.1)).toBeLessThan(0.001);
        expect(Math.abs(silence.trailingSilenceSeconds - 0.2)).toBeLessThan(0.001);
    });

    it('ignores dropouts shorter than 5 ms', () => {
        const tone = sine(1, 440, 0.3);

        expect(measureSilence([filled(tone, 0.5, 0.503, 0)], tone.length, SAMPLE_RATE).count).toBe(0);
    });

    it('reports a DC offset per channel in dBFS', () => {
        const offset = sum(sine(2, 440, 0.2), filled(new Float32Array(96000), 0, 2, 0.1));

        const dc = measureDcOffset([offset, sine(2, 440, 0.2)], offset.length);

        expect(dc.perChannel[0]!.mean).toBeCloseTo(0.1, 4);
        expect(dc.perChannel[0]!.dbfs).toBeCloseTo(-20, 0);
        expect(dc.perChannel[1]!.dbfs).toBeLessThan(-60);
        expect(dc.maxDbfs).toBe(dc.perChannel[0]!.dbfs);
    });

    it('reports runs at full scale per channel and ignores a lone loud sample', () => {
        const tone = sine(1, 440, 0.3);
        const lone = filled(tone, 0.2, 0.2 + 1 / SAMPLE_RATE, 1);
        const flattened = filled(tone, 0.625, 0.625 + 10 / SAMPLE_RATE, 1);

        const clipping = measureClipping([lone, flattened], tone.length, SAMPLE_RATE);

        expect(clipping.count).toBe(1);
        expect(clipping.events[0]).toMatchObject({ channel: 1, samples: 10 });
        expect(clipping.events[0]!.timeSeconds).toBeCloseTo(0.625, 4);
        expect(measureSamplePeakDbfs([flattened], tone.length)).toBeCloseTo(0, 5);
    });
});

describe('levels, loudness and onsets', () => {
    it('measures loudness and peaks of a known stereo sine', () => {
        const tone = sine(3, 1000, 0.5);

        const loudness = measureLoudnessMetrics([tone, tone], tone.length, SAMPLE_RATE);

        // A full-scale 1 kHz sine in both channels reads 0 LUFS (-3.01 in one); half amplitude is 6.02 dB lower.
        expect(loudness.integratedLufs).toBeCloseTo(-6.02, 1);
        expect(loudness.truePeakDbtp).toBeGreaterThan(-6.1);
        expect(loudness.truePeakDbtp).toBeLessThan(-5.7);
        expect(loudness.shortTermSeries).toHaveLength(1);
        expect(loudness.shortTermSeries[0]!.lufs).toBeCloseTo(loudness.shortTermMaxLufs ?? 0, 3);
    });

    it('measures the tail of a decaying note against its loudest 50 ms', () => {
        const decayRate = 0.2;
        const tone = sine(3, 440, 0.5);
        const decaying = Float32Array.from(tone, (value, index) => {
            const time = index / SAMPLE_RATE;
            return time < 0.5 ? value : value * Math.exp(-(time - 0.5) / decayRate);
        });

        const levels = measureLevels(decaying, SAMPLE_RATE);

        // The level falls 43.43 dB/s: 20 dB below the peak after 0.46 s, below -90 dBFS after 1.86 s.
        expect(levels.tailSeconds).toBeGreaterThan(1.28);
        expect(levels.tailSeconds).toBeLessThan(1.52);
        expect(levels.endLevelDbfs).toBeGreaterThan(-117.5);
        expect(levels.endLevelDbfs).toBeLessThan(-115.5);
    });

    it('estimates the noise floor from the quiet windows beneath a loud passage', () => {
        const hiss = noise(2, 0.001, 7);
        const loud = Float32Array.from({ length: hiss.length }, (_, index) =>
            index >= secondsToSample(1) && index < secondsToSample(1.5) ? 0.5 * Math.sin(index / 7) : 0
        );
        const programme = sum(hiss, loud);

        const levels = measureLevels(programme, SAMPLE_RATE);

        // Uniform noise of amplitude 0.001 has an RMS of 0.001 / sqrt(3), -64.77 dBFS.
        expect(levels.noiseFloorDbfs).toBeGreaterThan(-65.8);
        expect(levels.noiseFloorDbfs).toBeLessThan(-63.8);
    });

    it('detects onsets of separated bursts at their start times', () => {
        const burst = (start: number) => filled(new Float32Array(96000), start, start + 0.1, 1);
        const gate = sum(sum(burst(0.5), burst(1)), burst(1.5));
        const programme = Float32Array.from(sine(2, 1000, 0.3), (value, index) => value * gate[index]!);

        const onsets = measureOnsets(programme, SAMPLE_RATE);

        expect(onsets.count).toBe(3);
        for (const [index, time] of onsets.timesSeconds.entries()) {
            expect(Math.abs(time - [0.5, 1, 1.5][index]!)).toBeLessThan(0.01);
        }
    });
});

describe('stereo correlation', () => {
    it('is 1 for identical channels, -1 for inverted ones and null for mono', () => {
        const left = noise(1, 0.5, 3);

        expect(measureStereo([left, left], left.length, SAMPLE_RATE)!.correlation).toBeCloseTo(1, 5);
        expect(measureStereo([left, scaled(left, -1)], left.length, SAMPLE_RATE)!.correlation).toBeCloseTo(-1, 5);
        expect(measureStereo([left], left.length, SAMPLE_RATE)).toBeNull();
    });

    it('finds the 400 ms window where the channels cancel', () => {
        const left = noise(2, 0.5, 3);
        const right = Float32Array.from(left, (value, index) => (index < secondsToSample(1.2) ? value : -value));

        const stereo = measureStereo([left, right], left.length, SAMPLE_RATE)!;

        expect(stereo.minWindowCorrelation).toBeCloseTo(-1, 5);
        expect(stereo.minWindowTimeSeconds).toBeGreaterThanOrEqual(1.2);
        expect(stereo.correlation!).toBeGreaterThan(-0.5);
        expect(stereo.correlation!).toBeLessThan(0.5);
    });

    it('mixes channels to a mean mid signal', () => {
        const mid = mixToMono([Float32Array.of(1, 0), Float32Array.of(0, 1)], 2);

        expect(Array.from(mid)).toEqual([0.5, 0.5]);
    });
});
