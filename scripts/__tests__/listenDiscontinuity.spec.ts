import { describe, expect, it } from 'vitest';

import { measureDiscontinuities } from '../listening/clickMetrics.ts';

import { filled, SAMPLE_RATE, secondsToSample, sine } from './helpers/listenSignals.ts';

const ONE_MS = 0.001;

/** A tone whose phase jumps by pi at the first sample at or after `nearSeconds` where it sounds loud. */
function phaseJump(seconds: number, frequency: number, amplitude: number, nearSeconds: number) {
    let splice = secondsToSample(nearSeconds);
    while (Math.abs(Math.sin((2 * Math.PI * frequency * splice) / SAMPLE_RATE)) < 0.8) {
        splice++;
    }
    const length = secondsToSample(seconds);
    const signal = Float32Array.from({ length }, (_, index) => {
        const phase = (2 * Math.PI * frequency * index) / SAMPLE_RATE + (index >= splice ? Math.PI : 0);
        return amplitude * Math.sin(phase);
    });
    return { signal, spliceSeconds: splice / SAMPLE_RATE };
}

/** A few sines under a slow amplitude envelope: sounding, smooth, music-like material. */
function chord(seconds: number): Float32Array {
    const frequencies = [220, 277.18, 329.63, 440];
    return Float32Array.from({ length: secondsToSample(seconds) }, (_, index) => {
        const time = index / SAMPLE_RATE;
        const envelope = 0.7 + 0.3 * Math.sin(2 * Math.PI * 0.5 * time);
        const mix = frequencies.reduce((total, frequency) => total + Math.sin(2 * Math.PI * frequency * time), 0);
        return 0.08 * envelope * mix;
    });
}

describe('discontinuities in sounding material', () => {
    it('reports a pi phase-jump splice in a 440 Hz tone at the splice time', () => {
        const { signal, spliceSeconds } = phaseJump(2, 440, 0.3, 1);

        const { count, events } = measureDiscontinuities([signal], signal.length, SAMPLE_RATE);

        expect(count).toBe(1);
        expect(Math.abs(events[0]!.timeSeconds - spliceSeconds)).toBeLessThanOrEqual(ONE_MS);
    });

    it('reports a splice that drops samples out of a chord', () => {
        const mix = chord(2);
        const cut = secondsToSample(1);
        const spliced = Float32Array.from({ length: mix.length - 37 }, (_, index) =>
            index < cut ? mix[index]! : mix[index + 37]!
        );

        const { events } = measureDiscontinuities([spliced], spliced.length, SAMPLE_RATE);

        expect(events.some((event) => Math.abs(event.timeSeconds - cut / SAMPLE_RATE) <= ONE_MS)).toBe(true);
    });

    it('reports nothing in a clean 440 Hz tone', () => {
        const tone = sine(2, 440, 0.3);

        expect(measureDiscontinuities([tone], tone.length, SAMPLE_RATE).count).toBe(0);
    });

    it('reports nothing in a clean chord with a slow envelope', () => {
        const mix = chord(2);

        expect(measureDiscontinuities([mix], mix.length, SAMPLE_RATE).count).toBe(0);
    });

    it('still reports a step in near-silence', () => {
        const stepped = filled(new Float32Array(secondsToSample(2)), 1, 1.5, 0.5);

        const { events } = measureDiscontinuities([stepped], stepped.length, SAMPLE_RATE);

        expect(events.some((event) => Math.abs(event.timeSeconds - 1) <= ONE_MS)).toBe(true);
        expect(events.some((event) => Math.abs(event.timeSeconds - 1.5) <= ONE_MS)).toBe(true);
    });
});
