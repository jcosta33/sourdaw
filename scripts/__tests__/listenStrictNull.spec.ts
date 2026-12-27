import { describe, expect, it } from 'vitest';

import { analyzeSignal, type ListenReport } from '../listening/analyze.ts';
import { checkExpectations } from '../listening/checkExpectations.ts';
import { compareSignals } from '../listening/compareSignals.ts';
import { parseScenario, type Scenario } from '../listening/scenario.ts';

import { noise, SAMPLE_RATE, shifted } from './helpers/listenSignals.ts';

const BASE = {
    schema: 'sourdaw.listening-scenario/v1',
    id: 'strict-null',
    description: 'Strict null.',
    fixture: { kind: 'template', template: 'demo-amber-crumb' },
    steps: [
        { kind: 'capture', id: 'first', capture: { kind: 'export', range: 'song' } },
        { kind: 'capture', id: 'second', capture: { kind: 'export', range: 'song' } },
    ],
};

function scenarioWith(expectation: Record<string, unknown>): ParsedScenario {
    return parseScenario({ ...BASE, expectations: [expectation] });
}

type ParsedScenario = ReturnType<typeof parseScenario>;

function parsed(expectation: Record<string, unknown>): Scenario {
    const result = scenarioWith(expectation);
    if (!result.ok) {
        throw new Error(result.errors.join('; '));
    }
    return result.scenario;
}

const STRICT = {
    kind: 'null',
    id: 'repeatable',
    capture: 'second',
    reference: 'first',
    maxResidualDb: -60,
    strict: true,
};

const LENIENT = {
    kind: 'null',
    id: 'repeatable',
    capture: 'second',
    reference: 'first',
    maxResidualDb: -60,
};

function signalData(signal: Float32Array) {
    return { sampleRate: SAMPLE_RATE, channels: [signal], length: signal.length };
}

function judge(expectation: Record<string, unknown>, second: Float32Array, first: Float32Array) {
    const comparison = compareSignals(signalData(second), signalData(first), { alignMaxMs: 100 });
    const report: ListenReport = {
        ...analyzeSignal({
            ...signalData(second),
            inputPath: 'second.wav',
            inputSha256: '0'.repeat(64),
            title: null,
        }),
        comparison: { ...comparison, referencePath: 'first.wav' },
    };
    const [result] = checkExpectations(parsed(expectation), 'second', report, { referenceCaptureId: 'first' });
    return { comparison, result };
}

describe('strict null expectation', () => {
    const first = noise(1, 0.3, 11);

    it('accepts and parses strict on a null expectation', () => {
        const scenario = parsed(STRICT);

        expect(scenario.expectations[0]).toMatchObject({ kind: 'null', strict: true });
    });

    it('rejects strict combined with gainMatched and a non-boolean strict', () => {
        expect(scenarioWith({ ...STRICT, gainMatched: true }).ok).toBe(false);
        expect(scenarioWith({ ...STRICT, strict: 'yes' }).ok).toBe(false);
    });

    it('passes an identical render', () => {
        const { comparison, result } = judge(STRICT, Float32Array.from(first), first);

        expect(comparison.lengthDifferenceSamples).toBe(0);
        expect(result).toMatchObject({ status: 'pass' });
    });

    it('fails a truncated second render that the overlap alone would call a perfect null', () => {
        const truncated = first.slice(0, Math.floor(first.length * 0.8));

        const strict = judge(STRICT, truncated, first);
        const lenient = judge(LENIENT, truncated, first);

        expect(strict.comparison.lengthDifferenceSamples).toBe(truncated.length - first.length);
        expect(lenient.result).toMatchObject({ status: 'pass' });
        expect(strict.result).toMatchObject({ status: 'fail' });
    });

    it('fails a second render that is 1000 samples late and names the lag', () => {
        const late = shifted(first, 1000);

        const strict = judge(STRICT, late, first);
        const lenient = judge(LENIENT, late, first);

        expect(strict.comparison.lagSamples).toBe(1000);
        expect(lenient.result).toMatchObject({ status: 'pass' });
        expect(strict.result).toMatchObject({ status: 'fail', message: expect.stringContaining('1000') });
    });
});
