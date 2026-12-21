import { describe, expect, it } from 'vitest';

import { analyzeSignal, type ListenReport } from '../listening/analyze.ts';
import { checkExpectations } from '../listening/checkExpectations.ts';
import { compareSignals } from '../listening/compareSignals.ts';
import { formatTimestamp } from '../listening/dsp.ts';
import { analyzePeriodic } from '../listening/periodic.ts';
import { parseScenario, type Scenario } from '../listening/scenario.ts';

import { filled, noise, SAMPLE_RATE, secondsToSample, sine } from './helpers/listenSignals.ts';

const VALID = {
    schema: 'sourdaw.listening-scenario/v1',
    id: 'loop-seam',
    description: 'Loop bars 17-21 and listen to the seam.',
    fixture: { kind: 'template', template: 'demo-amber-crumb' },
    engine: { sampleRate: 48000, bufferFrames: 256 },
    steps: [
        { kind: 'setLoop', startBar: 17, endBar: 21 },
        { kind: 'seek', bar: 17 },
        { kind: 'play' },
        { kind: 'wait', seconds: 2 },
        { kind: 'capture', id: 'live', capture: { kind: 'loopback', seconds: 20, fromBar: 1 } },
        { kind: 'stop' },
        { kind: 'loopOff' },
        { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'song' } },
    ],
    expectations: [
        { kind: 'threshold', id: 'peak-ok', capture: 'mix', metric: 'truePeakDbtp', max: -1 },
        { kind: 'absent', id: 'seam-no-clicks', capture: 'live', event: 'clicks', withinSeconds: [0, 30] },
        { kind: 'null', id: 'live-matches-mix', capture: 'live', reference: 'mix', maxResidualDb: -40 },
        { kind: 'periodic', id: 'loop-repeats', capture: 'live', periodBeats: 16, bpm: 120, maxResidualDb: -50 },
    ],
};

function errorsFor(mutate: (draft: Record<string, unknown>) => void): string[] {
    const draft: Record<string, unknown> = structuredClone(VALID);
    mutate(draft);
    const result = parseScenario(draft);
    expect(result.ok).toBe(false);
    return result.ok ? [] : result.errors;
}

function expectError(errors: string[], path: string, text: string) {
    expect(errors.some((error) => error.startsWith(`${path}: `) && error.includes(text))).toBe(true);
}

describe('scenario validator', () => {
    it('accepts a complete scenario and keeps its content', () => {
        const result = parseScenario(VALID);

        expect(result.ok).toBe(true);
        expect(result.ok && result.scenario.steps).toHaveLength(8);
        expect(result.ok && result.scenario.expectations.map((entry) => entry.kind)).toEqual([
            'threshold',
            'absent',
            'null',
            'periodic',
        ]);
        expect(result.ok && result.scenario.engine).toEqual({ sampleRate: 48000, bufferFrames: 256 });
    });

    it('names allowed kinds for an unknown step and expectation kind', () => {
        const stepErrors = errorsFor((draft) => {
            (draft.steps as unknown[])[1] = { kind: 'teleport' };
        });
        const expectationErrors = errorsFor((draft) => {
            (draft.expectations as unknown[])[0] = { kind: 'vibes', id: 'x', capture: 'mix' };
        });

        expectError(stepErrors, '/steps/1/kind', 'setLoop, loopOff, seek, play, stop, wait, capture');
        expectError(expectationErrors, '/expectations/0/kind', 'threshold, absent, report, null, periodic');
    });

    it('rejects references to undeclared captures, duplicate ids and self-reference', () => {
        const undeclared = errorsFor((draft) => {
            (draft.expectations as Record<string, unknown>[])[1]!.capture = 'nope';
        });
        const duplicateExpectation = errorsFor((draft) => {
            (draft.expectations as Record<string, unknown>[])[1]!.id = 'peak-ok';
        });
        const duplicateCapture = errorsFor((draft) => {
            (draft.steps as Record<string, unknown>[])[7]!.id = 'live';
        });
        const selfReference = errorsFor((draft) => {
            (draft.expectations as Record<string, unknown>[])[2]!.reference = 'live';
        });

        expectError(undeclared, '/expectations/1/capture', 'undeclared capture "nope"');
        expectError(duplicateExpectation, '/expectations/1/id', 'duplicate');
        expectError(duplicateCapture, '/steps/7/id', 'duplicate capture id');
        expectError(selfReference, '/expectations/2/reference', 'must differ');
    });

    it('rejects unknown keys, missing bounds and bad values with their paths', () => {
        const unknownKey = errorsFor((draft) => {
            (draft.expectations as Record<string, unknown>[])[0]!.extra = 1;
        });
        const noBound = errorsFor((draft) => {
            delete (draft.expectations as Record<string, unknown>[])[0]!.max;
        });
        const badLoop = errorsFor((draft) => {
            (draft.steps as Record<string, unknown>[])[0]!.endBar = 17;
        });
        const badMetric = errorsFor((draft) => {
            (draft.expectations as Record<string, unknown>[])[0]!.metric = 'loudness';
        });
        const badTemplate = errorsFor((draft) => {
            draft.fixture = { kind: 'template', template: 'Not Kebab' };
        });
        const badSchema = errorsFor((draft) => {
            draft.schema = 'sourdaw.listening-scenario/v2';
        });
        const topLevelKey = errorsFor((draft) => {
            draft.surprise = true;
        });

        expectError(unknownKey, '/expectations/0/extra', 'unknown key');
        expectError(noBound, '/expectations/0', 'at least one bound');
        expectError(badLoop, '/steps/0/endBar', 'greater than startBar');
        expectError(badMetric, '/expectations/0/metric', 'integratedLufs');
        expectError(badTemplate, '/fixture/template', 'kebab-case');
        expectError(badSchema, '/schema', 'sourdaw.listening-scenario/v1');
        expectError(topLevelKey, '/surprise', 'unknown key');
    });
});

function reportWithTwoClicks(): ListenReport {
    const tone = sine(1.5, 440, 0.2);
    tone[secondsToSample(0.428)] = tone[secondsToSample(0.428)]! + 0.5;
    tone[secondsToSample(0.857)] = tone[secondsToSample(0.857)]! + 0.5;
    return analyzeSignal({
        channels: [tone],
        length: tone.length,
        sampleRate: SAMPLE_RATE,
        inputPath: 'capture.wav',
        inputSha256: '0'.repeat(64),
        title: null,
    });
}

function scenarioWith(expectations: unknown[]): Scenario {
    const result = parseScenario({ ...VALID, expectations });
    if (!result.ok) {
        throw new Error(result.errors.join('; '));
    }
    return result.scenario;
}

describe('expectation checker', () => {
    const report = reportWithTwoClicks();

    it('formats timestamps as m:ss.mmm', () => {
        expect(formatTimestamp(11.428)).toBe('0:11.428');
        expect(formatTimestamp(61.0004)).toBe('1:01.000');
    });

    it('names the expectation, the events and their timestamps when clicks are present', () => {
        const scenario = scenarioWith([{ kind: 'absent', id: 'seam-no-clicks', capture: 'live', event: 'clicks' }]);

        const [result] = checkExpectations(scenario, 'live', report);

        expect(result).toMatchObject({
            id: 'seam-no-clicks',
            kind: 'absent',
            passed: false,
            message: 'seam-no-clicks: 2 clicks at 0:00.428, 0:00.857',
        });
        expect(result!.timestamps[0]).toBeCloseTo(0.428, 3);
        expect(result!.timestamps[1]).toBeCloseTo(0.857, 3);
    });

    it('counts only events inside withinSeconds', () => {
        const scenario = scenarioWith([
            { kind: 'absent', id: 'late', capture: 'live', event: 'clicks', withinSeconds: [0.8, 0.9] },
            { kind: 'absent', id: 'early-gap', capture: 'live', event: 'clicks', withinSeconds: [1, 1.4] },
        ]);

        const [late, quiet] = checkExpectations(scenario, 'live', report);

        expect(late).toMatchObject({
            passed: false,
            message: expect.stringContaining('1 clicks within 0:00.800-0:00.900 at 0:00.857'),
        });
        expect(quiet).toMatchObject({ passed: true });
    });

    it('fails an absent check on the total count when the event list was capped', () => {
        const capped: ListenReport = { ...report, clicks: { count: 1500, events: report.clicks.events } };
        const scenario = scenarioWith([{ kind: 'absent', id: 'no-clicks', capture: 'live', event: 'clicks' }]);

        const [result] = checkExpectations(scenario, 'live', capped);

        expect(result!.passed).toBe(false);
        expect(result!.message).toContain('1500 clicks (2 listed)');
    });

    it('cannot prove absence in a range when the event list was truncated', () => {
        const capped: ListenReport = { ...report, clicks: { count: 1500, events: report.clicks.events } };
        const scenario = scenarioWith([
            { kind: 'absent', id: 'quiet', capture: 'live', event: 'clicks', withinSeconds: [1, 1.4] },
        ]);

        const [result] = checkExpectations(scenario, 'live', capped);

        expect(result).toMatchObject({
            passed: false,
            message: expect.stringContaining('event list truncated'),
        });
        expect(result!.message).toContain('cannot prove absence in range');
    });

    it('fails a null expectation when the reference capture id is unknown', () => {
        const comparison = compareSignals(
            { sampleRate: SAMPLE_RATE, channels: [noise(1, 0.5, 8)], length: SAMPLE_RATE },
            { sampleRate: SAMPLE_RATE, channels: [noise(1, 0.5, 8)], length: SAMPLE_RATE }
        );
        const compared: ListenReport = { ...report, comparison: { ...comparison, referencePath: 'mix.wav' } };
        const scenario = scenarioWith([
            { kind: 'null', id: 'matches', capture: 'live', reference: 'mix', maxResidualDb: -40 },
        ]);

        const [result] = checkExpectations(scenario, 'live', compared);

        expect(result).toMatchObject({ passed: false, message: expect.stringContaining('reference capture id') });
    });

    it('checks threshold bounds and reports the observed value', () => {
        const scenario = scenarioWith([
            { kind: 'threshold', id: 'quiet', capture: 'live', metric: 'truePeakDbtp', max: -30 },
            { kind: 'threshold', id: 'peak-ok', capture: 'live', metric: 'truePeakDbtp', max: 0 },
            { kind: 'threshold', id: 'wide', capture: 'live', metric: 'stereo.correlation', min: 0.5 },
            { kind: 'threshold', id: 'length', capture: 'live', metric: 'durationSeconds', min: 1.4, max: 1.6 },
        ]);

        const [quiet, ok, wide, length] = checkExpectations(scenario, 'live', report);

        expect(quiet!.passed).toBe(false);
        expect(quiet!.message).toMatch(/^quiet: truePeakDbtp = -\d+\.\d{3} is above the maximum -30$/);
        expect(ok!.passed).toBe(true);
        expect(wide).toMatchObject({ passed: false, message: expect.stringContaining('not available') });
        expect(length!.passed).toBe(true);
    });

    it('only evaluates expectations of the named capture', () => {
        const results = checkExpectations(parseOrThrow(), 'mix', report);

        expect(results.map((entry) => entry.id)).toEqual(['peak-ok']);
    });

    it('fails a null expectation without a reference instead of passing', () => {
        const scenario = scenarioWith([
            { kind: 'null', id: 'matches', capture: 'live', reference: 'mix', maxResidualDb: -40 },
        ]);

        const [result] = checkExpectations(scenario, 'live', report);

        expect(result).toMatchObject({ passed: false, message: expect.stringContaining('no reference supplied') });
    });

    it('judges a null expectation by the comparison and names the worst window', () => {
        const reference = noise(1, 0.5, 8);
        const capture = Float32Array.from(reference, (value, index) =>
            index >= 24000 && index < 28800 ? 1.5 * value : value
        );
        const comparison = compareSignals(
            { sampleRate: SAMPLE_RATE, channels: [capture], length: capture.length },
            { sampleRate: SAMPLE_RATE, channels: [reference], length: reference.length }
        );
        const compared: ListenReport = { ...report, comparison: { ...comparison, referencePath: 'mix.wav' } };
        const scenario = scenarioWith([
            { kind: 'null', id: 'tight', capture: 'live', reference: 'mix', maxResidualDb: -40 },
            { kind: 'null', id: 'loose', capture: 'live', reference: 'mix', maxResidualDb: -10 },
        ]);

        const [tight, loose] = checkExpectations(scenario, 'live', compared, { referenceCaptureId: 'mix' });
        const [wrong] = checkExpectations(scenario, 'live', compared, { referenceCaptureId: 'other' });

        expect(tight!.passed).toBe(false);
        expect(tight!.message).toContain('worst window at 0:00.500');
        expect(tight!.timestamps[0]).toBeCloseTo(0.5, 3);
        expect(loose!.passed).toBe(true);
        expect(wrong!.message).toContain('reference is capture "other"');
    });

    it('names the iteration start of a periodic mismatch', () => {
        const period = noise(0.5, 0.5, 21);
        const looped = Float32Array.from({ length: 6 * period.length }, (_, index) => period[index % period.length]!);
        const glitched = filled(looped, 1.7, 1.71, 0.4);
        const scenario = scenarioWith([
            { kind: 'periodic', id: 'loop-repeats', capture: 'live', periodBeats: 1, bpm: 120, maxResidualDb: -50 },
        ]);
        const periodic = {
            'loop-repeats': analyzePeriodic([glitched], glitched.length, SAMPLE_RATE, { periodBeats: 1, bpm: 120 }),
        };

        const [result] = checkExpectations(scenario, 'live', report, { periodic });

        expect(result!.passed).toBe(false);
        expect(result!.message).toContain('at 0:01.000');
        expect(result!.message).toContain('0:01.500');
        expect(result!.timestamps).toEqual([1, 1.5]);
    });
});

function parseOrThrow(): Scenario {
    const result = parseScenario(VALID);
    if (!result.ok) {
        throw new Error(result.errors.join('; '));
    }
    return result.scenario;
}
