import { describe, expect, it } from 'vitest';

import { analyzeSignal, type ListenReport } from '../listening/analyze.ts';
import {
    applicableResults,
    checkExpectations,
    noApplicableMessage,
    verdictExitCode,
} from '../listening/checkExpectations.ts';
import { compareSignals } from '../listening/compareSignals.ts';
import { renderMarkdown } from '../listening/renderReport.ts';
import { classifyEngineTitle, summarizeEngineTitles } from '../listening/runner/engineProbe.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';
import { finalExitCode } from '../listening/runner/runScenario.ts';
import { renderSummary } from '../listening/runner/summary.ts';
import { parseScenario, type Scenario } from '../listening/scenario.ts';

import { noise, SAMPLE_RATE, secondsToSample, sine } from './helpers/listenSignals.ts';

const BASE = {
    schema: 'sourdaw.listening-scenario/v1',
    id: 'tri-state',
    description: 'Tri-state expectation results.',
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

function compared(): ListenReport {
    const tone = sine(1.5, 440, 0.2);
    tone[secondsToSample(0.5)] = tone[secondsToSample(0.5)]! + 0.5;
    const report = analyzeSignal({
        channels: [tone],
        length: tone.length,
        sampleRate: SAMPLE_RATE,
        inputPath: 'capture.wav',
        inputSha256: '0'.repeat(64),
        title: null,
    });
    const reference = noise(1, 0.5, 8);
    const comparison = compareSignals(
        { sampleRate: SAMPLE_RATE, channels: [reference], length: reference.length },
        { sampleRate: SAMPLE_RATE, channels: [reference], length: reference.length }
    );
    return { ...report, comparison: { ...comparison, referencePath: 'mix.wav' } };
}

const NULL_EXPECTATION = {
    kind: 'null',
    id: 'live-matches-mix',
    capture: 'live',
    reference: 'mix',
    maxResidualDb: -20,
};
const ABSENT_EXPECTATION = { kind: 'absent', id: 'no-silence', capture: 'live', event: 'silenceGaps' };

describe('tri-state expectation results', () => {
    it('reports a null expectation as not applicable when the live capture was not native', () => {
        const [result] = checkExpectations(scenarioWith([NULL_EXPECTATION]), 'live', compared(), {
            referenceCaptureId: 'mix',
            nonNativeEngine: 'Web Audio',
        });

        expect(result).toMatchObject({
            status: 'not-applicable',
            passed: false,
            message: 'live-matches-mix: not applicable: cross-engine comparison (Web Audio live vs native export)',
        });
    });

    it('judges the same null expectation normally when no non-native engine is named', () => {
        const [result] = checkExpectations(scenarioWith([NULL_EXPECTATION]), 'live', compared(), {
            referenceCaptureId: 'mix',
        });

        expect(result).toMatchObject({ status: 'pass', passed: true });
    });

    it('derives passed from status for pass and fail', () => {
        const results = checkExpectations(
            scenarioWith([
                ABSENT_EXPECTATION,
                { kind: 'absent', id: 'no-clicks', capture: 'live', event: 'clicks', withinSeconds: [0, 2] },
            ]),
            'live',
            compared()
        );

        for (const result of results) {
            expect(result.passed).toBe(result.status === 'pass');
        }
    });

    it('leaves not-applicable results out of the verdict and the pass count', () => {
        const results = checkExpectations(scenarioWith([NULL_EXPECTATION, ABSENT_EXPECTATION]), 'live', compared(), {
            referenceCaptureId: 'mix',
            nonNativeEngine: 'Web Audio',
        });

        expect(applicableResults(results).map((result) => result.id)).toEqual(['no-silence']);
        expect(verdictExitCode(results)).toBe(0);
    });

    it('fails with "no applicable expectations" when every expectation was not applicable', () => {
        const results = checkExpectations(scenarioWith([NULL_EXPECTATION]), 'live', compared(), {
            referenceCaptureId: 'mix',
            nonNativeEngine: 'Web Audio',
        });

        expect(verdictExitCode(results)).toBe(1);
        expect(noApplicableMessage(results)).toContain('no applicable expectations');
    });

    it('lists not-applicable results under their own heading in the report', () => {
        const results = checkExpectations(scenarioWith([NULL_EXPECTATION, ABSENT_EXPECTATION]), 'live', compared(), {
            referenceCaptureId: 'mix',
            nonNativeEngine: 'Web Audio',
        });

        const markdown = renderMarkdown(compared(), results);

        expect(markdown).toContain('## Not applicable');
        expect(markdown).toMatch(/## Not applicable\n\n- N\/A live-matches-mix: not applicable: cross-engine/u);
        expect(markdown.split('## Not applicable')[0]).not.toContain('live-matches-mix');
    });
});

describe('seam windows', () => {
    const seam = (index: number) => ({
        kind: 'absent',
        id: `seam-${index}`,
        capture: 'live',
        event: 'clicks',
        aroundSeam: { periodBeats: 16, bpm: 84, index, halfWidthSeconds: 0.5 },
    });

    function clickReport(atSeconds: number): ListenReport {
        const tone = sine(30, 440, 0.2);
        tone[secondsToSample(atSeconds)] = tone[secondsToSample(atSeconds)]! + 0.6;
        return analyzeSignal({
            channels: [tone],
            length: tone.length,
            sampleRate: SAMPLE_RATE,
            inputPath: 'capture.wav',
            inputSha256: '0'.repeat(64),
            title: null,
        });
    }

    it('places a seam at the Play time plus whole periods and flags an event inside its window', () => {
        // Period 16 beats at 84 BPM = 11.4286 s; with Play at 1 s, seam 1 sits at 12.4286 s.
        const report = clickReport(12.6);

        const [first, second] = checkExpectations(scenarioWith([seam(1), seam(2)]), 'live', report, {
            playStartSeconds: 1,
        });

        expect(first).toMatchObject({ status: 'fail' });
        expect(first!.message).toContain('0:12');
        expect(second).toMatchObject({ status: 'pass' });
    });

    it('fails an expectation that needs the Play time when none was recorded', () => {
        const [result] = checkExpectations(scenarioWith([seam(1)]), 'live', clickReport(5));

        expect(result).toMatchObject({ status: 'fail', message: expect.stringContaining('Play time') });
    });

    it('rejects an absent expectation with both withinSeconds and aroundSeam', () => {
        const result = parseScenario({
            ...BASE,
            expectations: [{ ...seam(1), withinSeconds: [0, 1] }],
        });

        expect(result.ok).toBe(false);
    });
});

describe('engine title classification', () => {
    it('names the engine a status bar title reports', () => {
        expect(classifyEngineTitle('Engine: native running · 48 kHz')).toBe('native');
        expect(classifyEngineTitle('Engine: Web Audio running · 48 kHz')).toBe('web-audio');
        expect(classifyEngineTitle('Engine: native (no reading yet)')).toBe('unknown');
        expect(classifyEngineTitle(null)).toBe('unknown');
    });

    it('calls a capture native only when every sample was native', () => {
        expect(summarizeEngineTitles(['Engine: native running', 'Engine: native running']).kind).toBe('native');
        expect(summarizeEngineTitles(['Engine: native running', 'Engine: Web Audio running']).kind).toBe('web-audio');
        expect(summarizeEngineTitles([]).kind).toBe('unknown');
    });
});

describe('scenario exit code', () => {
    function recordWith(results: ReturnType<typeof checkExpectations>) {
        const record = createRunRecord({
            scenarioId: 'tri-state',
            scenarioPath: 'tri-state.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: 'restore',
        });
        record.analyses.push({
            captureId: 'live',
            directory: 'analysis/live',
            exitCode: verdictExitCode(results),
            results,
            error: null,
            reference: null,
        });
        return record;
    }

    const notApplicable = () =>
        checkExpectations(scenarioWith([NULL_EXPECTATION]), 'live', compared(), {
            referenceCaptureId: 'mix',
            nonNativeEngine: 'Web Audio',
        });

    it('exits 1 when every expectation of the scenario was not applicable', () => {
        expect(finalExitCode(recordWith(notApplicable()))).toBe(1);
    });

    it('exits 0 when the applicable expectations pass and the rest are not applicable', () => {
        const mixed = checkExpectations(scenarioWith([NULL_EXPECTATION, ABSENT_EXPECTATION]), 'live', compared(), {
            referenceCaptureId: 'mix',
            nonNativeEngine: 'Web Audio',
        });

        expect(finalExitCode(recordWith(mixed))).toBe(0);
    });

    it('lists not-applicable results under their own heading in summary.md', () => {
        const record = recordWith(notApplicable());

        const summary = renderSummary(record);

        expect(summary).toContain('## Not applicable');
        expect(summary).toContain('No applicable expectations');
        expect(summary).toContain('N/A (capture `live`)');
    });
});
