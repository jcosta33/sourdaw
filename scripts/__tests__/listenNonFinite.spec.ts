import { describe, expect, it } from 'vitest';

import { analyzeSignal, type ListenReport } from '../listening/analyze.ts';
import { checkExpectations, nonFiniteResult, verdictExitCode } from '../listening/checkExpectations.ts';
import { compareSignals } from '../listening/compareSignals.ts';
import { amplitudeToDb } from '../listening/dsp.ts';
import { parseScenario, type Scenario } from '../listening/scenario.ts';

import { noise, SAMPLE_RATE, secondsToSample, sine } from './helpers/listenSignals.ts';

const BASE = {
    schema: 'sourdaw.listening-scenario/v1',
    id: 'non-finite',
    description: 'Non-finite samples.',
    fixture: { kind: 'template', template: 'demo-amber-crumb' },
    steps: [
        { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'song' } },
        { kind: 'capture', id: 'live', capture: { kind: 'loopback', seconds: 5 } },
    ],
};

function scenarioWith(expectations: unknown[]): Scenario {
    const result = parseScenario({ ...BASE, expectations });
    if (!result.ok) {
        throw new Error(result.errors.join('; '));
    }
    return result.scenario;
}

function report(signal: Float32Array): ListenReport {
    return analyzeSignal({
        channels: [signal],
        length: signal.length,
        sampleRate: SAMPLE_RATE,
        inputPath: 'capture.wav',
        inputSha256: '0'.repeat(64),
        title: null,
    });
}

function withRun(signal: Float32Array, atSeconds: number, samples: number, value = Number.NaN): Float32Array {
    const copy = Float32Array.from(signal);
    copy.fill(value, secondsToSample(atSeconds), secondsToSample(atSeconds) + samples);
    return copy;
}

describe('non-finite samples', () => {
    it('never maps a non-finite amplitude to the silence floor', () => {
        expect(amplitudeToDb(Number.NaN)).toBeNaN();
        expect(Number.isFinite(amplitudeToDb(Number.POSITIVE_INFINITY))).toBe(false);
        expect(amplitudeToDb(0)).toBe(-200);
    });

    it('reports a NaN run with its timestamp and length', () => {
        const { nonFinite } = report(withRun(sine(1.5, 440, 0.2), 0.5, 100));

        expect(nonFinite.count).toBe(1);
        expect(nonFinite.samples).toBe(100);
        expect(nonFinite.events[0]?.timeSeconds).toBeCloseTo(0.5, 3);
        expect(nonFinite.events[0]?.durationSeconds).toBeCloseTo(100 / SAMPLE_RATE, 5);
    });

    it('counts Infinity as non-finite as well', () => {
        const { nonFinite } = report(withRun(sine(1, 440, 0.2), 0.25, 10, Number.POSITIVE_INFINITY));

        expect(nonFinite.count).toBe(1);
    });

    it('does not count a clean capture', () => {
        expect(report(sine(1, 440, 0.2)).nonFinite).toEqual({ count: 0, samples: 0, events: [] });
    });

    it('finds a click that follows a NaN run', () => {
        const tone = sine(1.5, 440, 0.2);
        tone[secondsToSample(1)] = tone[secondsToSample(1)]! + 0.5;

        const { clicks } = report(withRun(tone, 0.2, 50));

        expect(clicks.events.some((click) => Math.abs(click.timeSeconds - 1) < 0.002)).toBe(true);
    });

    it('does not count a NaN run as silence', () => {
        const { silenceGaps } = report(withRun(sine(1.5, 440, 0.2), 0.5, 4800));

        expect(silenceGaps.count).toBe(0);
    });

    it('lets an absent nonFinite expectation fail on a NaN run and pass on a clean capture', () => {
        const scenario = scenarioWith([{ kind: 'absent', id: 'finite', capture: 'live', event: 'nonFinite' }]);

        const [bad] = checkExpectations(scenario, 'live', report(withRun(sine(1, 440, 0.2), 0.5, 10)));
        const [good] = checkExpectations(scenario, 'live', report(sine(1, 440, 0.2)));

        expect(bad).toMatchObject({ status: 'fail', message: expect.stringContaining('non-finite') });
        expect(good).toMatchObject({ status: 'pass' });
    });

    it('fails a render-twice null whose second render holds a NaN burst', () => {
        const first = noise(1, 0.3, 4);
        const second = withRun(first, 0.5, 200);
        const comparison = compareSignals(
            { sampleRate: SAMPLE_RATE, channels: [second], length: second.length },
            { sampleRate: SAMPLE_RATE, channels: [first], length: first.length }
        );
        const [result] = checkExpectations(
            scenarioWith([{ kind: 'null', id: 'repeatable', capture: 'live', reference: 'mix', maxResidualDb: -60 }]),
            'live',
            { ...report(second), comparison: { ...comparison, referencePath: 'mix.wav' } },
            { referenceCaptureId: 'mix' }
        );

        expect(Number.isFinite(comparison.nullResidualDb)).toBe(false);
        expect(result).toMatchObject({ status: 'fail' });
    });

    it('fails a threshold whose metric is NaN', () => {
        const scenario = scenarioWith([
            { kind: 'threshold', id: 'peak', capture: 'live', metric: 'samplePeakDbfs', max: 0 },
        ]);
        const broken = { ...report(sine(1, 440, 0.2)), samplePeakDbfs: Number.NaN };
        const result = checkExpectations(scenario, 'live', broken)[0];

        expect(result).toMatchObject({ status: 'fail' });
    });

    it('fails a periodic expectation whose residual is not a number', () => {
        const scenario = scenarioWith([
            { kind: 'periodic', id: 'repeats', capture: 'live', periodBeats: 4, bpm: 120, maxResidualDb: -20 },
        ]);

        const [result] = checkExpectations(scenario, 'live', report(sine(1, 440, 0.2)), {
            periodic: {
                repeats: { periodSamples: 96000, iterations: [{ startSeconds: 0, residualDb: Number.NaN }] },
            },
        });

        expect(result).toMatchObject({ status: 'fail' });
    });

    it('makes any non-finite sample a failing built-in result even without expectations', () => {
        expect(nonFiniteResult(report(sine(1, 440, 0.2)))).toBeNull();

        const failing = nonFiniteResult(report(withRun(sine(1, 440, 0.2), 0.5, 10)));

        expect(failing).toMatchObject({ id: 'no-non-finite-samples', status: 'fail' });
        expect(verdictExitCode(failing === null ? [] : [failing])).toBe(1);
    });
});
