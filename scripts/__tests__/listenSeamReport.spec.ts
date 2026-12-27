import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applicableResults, verdictExitCode } from '../listening/checkExpectations.ts';
import { writeWav } from '../listening/readWav.ts';
import { renderMarkdown } from '../listening/renderReport.ts';
import { analyzeCaptureFile } from '../listening/runListen.ts';
import { parseScenario } from '../listening/scenario.ts';

import { noise, SAMPLE_RATE, secondsToSample } from './helpers/listenSignals.ts';

// Seam 1 of an 8-beat loop at 120 BPM is predicted 4 s after Play, so at 4.5 s with Play at 0.5 s.
const PLAY_SECONDS = 0.5;
const SEAM = { periodBeats: 8, bpm: 120, index: 1, halfWidthSeconds: 0.5 };

/** Uniform noise never trips the discontinuity detector; a single-sample spike does. */
function withSpikes(signal: Float32Array, spikesAt: readonly number[]): Float32Array {
    const copy = Float32Array.from(signal);
    for (const at of spikesAt) {
        copy[secondsToSample(at)] = 0.9;
    }
    return copy;
}

const SCENARIO = {
    schema: 'sourdaw.listening-scenario/v1',
    id: 'seam-report',
    description: 'Seam discontinuities reported on a demo fixture.',
    fixture: { kind: 'template', template: 'demo-amber-crumb' },
    steps: [
        { kind: 'setLoop', startBar: 1, endBar: 3 },
        { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } },
        { kind: 'capture', id: 'live', capture: { kind: 'loopback', seconds: 8 } },
    ],
    expectations: [
        {
            kind: 'report',
            id: 'seam-1-hits',
            capture: 'live',
            event: 'discontinuities',
            reference: 'mix',
            aroundSeam: SEAM,
        },
        { kind: 'absent', id: 'seam-1-no-silence-gaps', capture: 'live', event: 'silenceGaps', aroundSeam: SEAM },
    ],
};

describe('seam discontinuities on a demo scenario', () => {
    let work: string;

    beforeEach(() => {
        work = mkdtempSync(join(tmpdir(), 'listen-seam-report-'));
    });

    afterEach(() => {
        rmSync(work, { recursive: true, force: true });
    });

    function analyze(live: Float32Array, exported: Float32Array) {
        const scenarioPath = join(work, 'scenario.json');
        const livePath = join(work, 'live.wav');
        const mixPath = join(work, 'mix.wav');
        writeFileSync(scenarioPath, JSON.stringify(SCENARIO));
        writeFileSync(livePath, writeWav({ sampleRate: SAMPLE_RATE, channels: [live], format: 'float32' }));
        writeFileSync(mixPath, writeWav({ sampleRate: SAMPLE_RATE, channels: [exported], format: 'float32' }));
        const out = join(work, 'out');
        const analysis = analyzeCaptureFile(
            {
                input: livePath,
                out,
                reference: mixPath,
                referenceCapture: 'mix',
                scenario: scenarioPath,
                capture: 'live',
                title: null,
            },
            { playStartSeconds: PLAY_SECONDS }
        );
        return { analysis, written: JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')) };
    }

    it('reports a seam hit with its time, level, approximate offset and export cross-check, and does not fail', () => {
        const live = withSpikes(noise(8, 0.02, 3), [4.8]);
        const exported = withSpikes(noise(4, 0.02, 5), [0.32]);

        const { analysis, written } = analyze(live, exported);

        const [hits, gaps] = analysis.results;
        expect(hits).toMatchObject({ id: 'seam-1-hits', status: 'informational', passed: false });
        expect(hits!.message).toContain('INFORMATIONAL');
        expect(hits!.message).toContain('4.800 s');
        expect(hits!.message).toMatch(/\d+\.\d dB/u);
        expect(hits!.message).toContain('+0.300 s from the predicted seam (approximate)');
        expect(hits!.message).toContain('export hits near 0.300 s: 0.320 s');
        expect(hits!.timestamps).toHaveLength(1);
        expect(Math.abs(hits!.timestamps[0]! - 4.8)).toBeLessThanOrEqual(0.001);
        expect(gaps).toMatchObject({ status: 'pass' });
        expect(applicableResults(analysis.results).map((result) => result.id)).toEqual(['seam-1-no-silence-gaps']);
        expect(analysis.exitCode).toBe(0);
        expect(written.expectations[0].status).toBe('informational');
    });

    it('says when the export has no hit near the same position', () => {
        const live = withSpikes(noise(8, 0.02, 3), [4.8]);

        const { analysis } = analyze(live, noise(4, 0.02, 5));

        expect(analysis.results[0]!.message).toContain('export hits near 0.300 s: none');
        expect(analysis.exitCode).toBe(0);
    });

    it('still fails the run on a pass/fail expectation next to an informational one', () => {
        const live = noise(8, 0.02, 3);
        live.fill(0, secondsToSample(4.4), secondsToSample(4.7));

        const { analysis } = analyze(live, noise(4, 0.02, 5));

        expect(analysis.results[1]).toMatchObject({ id: 'seam-1-no-silence-gaps', status: 'fail' });
        expect(analysis.exitCode).toBe(1);
    });

    it('lists informational results under their own heading in report.md, apart from the verdict', () => {
        const live = withSpikes(noise(8, 0.02, 3), [4.8]);

        const { analysis } = analyze(live, noise(4, 0.02, 5));
        const markdown = renderMarkdown(analysis.report, analysis.results);

        expect(markdown).toContain('## Informational');
        expect(markdown.split('## Informational')[1]).toContain('seam-1-hits');
        expect(markdown.split('## Informational')[0]).not.toContain('seam-1-hits');
    });

    it('fails a run whose only expectations are informational', () => {
        const live = withSpikes(noise(8, 0.02, 3), [4.8]);
        const { analysis } = analyze(live, noise(4, 0.02, 5));

        expect(verdictExitCode([analysis.results[0]!])).toBe(1);
    });
});

describe('demo scenario validation', () => {
    it('refuses a pass/fail discontinuity expectation on a demo fixture', () => {
        const scoped = parseScenario({
            ...SCENARIO,
            expectations: [
                { kind: 'absent', id: 'seam-1-clean', capture: 'live', event: 'discontinuities', aroundSeam: SEAM },
            ],
        });
        const whole = parseScenario({
            ...SCENARIO,
            expectations: [{ kind: 'absent', id: 'clean', capture: 'live', event: 'discontinuities' }],
        });

        expect(scoped.ok).toBe(false);
        expect(whole.ok).toBe(false);
        expect(scoped.ok ? [] : scoped.errors.join(' ')).toContain('report');
        expect(parseScenario(SCENARIO).ok).toBe(true);
    });

    it('requires a report reference to be a declared capture other than the one checked', () => {
        const report = SCENARIO.expectations[0]!;
        const undeclared = parseScenario({ ...SCENARIO, expectations: [{ ...report, reference: 'other' }] });
        const self = parseScenario({ ...SCENARIO, expectations: [{ ...report, reference: 'live' }] });

        expect(undeclared.ok).toBe(false);
        expect(self.ok).toBe(false);
    });

    it('reports every seam of the live pilots and keeps their gap checks pass/fail', () => {
        for (const name of ['amber-crumb-wrap', 'amber-crumb-loop-seam']) {
            const path = join(process.cwd(), 'scripts', 'listening', 'scenarios', `${name}.json`);
            const parsed = parseScenario(JSON.parse(readFileSync(path, 'utf8')));
            if (!parsed.ok) {
                throw new Error(parsed.errors.join('; '));
            }
            const { expectations } = parsed.scenario;
            const reported = expectations.filter((entry) => entry.kind === 'report');
            const gapSeams = expectations.filter(
                (entry) => entry.kind === 'absent' && entry.event === 'silenceGaps' && entry.aroundSeam !== undefined
            );

            expect(reported.length).toBeGreaterThan(0);
            expect(reported.map((entry) => entry.reference)).toEqual(reported.map(() => 'mix'));
            expect(gapSeams).toHaveLength(reported.length);
        }
    });
});
