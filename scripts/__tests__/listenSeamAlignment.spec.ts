import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { analyzeCaptureFile } from '../listening/runListen.ts';
import { writeWav } from '../listening/readWav.ts';
import { parseScenario } from '../listening/scenario.ts';
import { SEAM_MIN_CORRELATION } from '../listening/seamAlignment.ts';

import { noise, SAMPLE_RATE, secondsToSample } from './helpers/listenSignals.ts';

// A 4 s loop (8 beats at 120 BPM). Play is pressed 0.5 s into the capture and the first seam is
// one loop later, so Play + whole beats predicts 4.5 s; output latency puts the audible seam at 4.75 s.
const BPM = 120;
const LOOP_BEATS = 8;
const LOOP_SECONDS = 4;
const PLAY_SECONDS = 0.5;
const PREDICTED_SEAM = 4.5;
const AUDIBLE_SEAM = 4.75;
const CAPTURE_SECONDS = 13;

/** Uniform noise never trips the discontinuity detector; a single-sample spike does. */
function exportLoop(spikesAt: readonly number[] = []): Float32Array {
    const loop = noise(LOOP_SECONDS, 0.02, 11);
    for (const at of spikesAt) {
        loop[secondsToSample(at)] = 0.9;
    }
    return loop;
}

/** The loop played on repeat with its seams at `AUDIBLE_SEAM + k * LOOP_SECONDS`, plus extra spikes. */
function liveLoop(loop: Float32Array, spikesAt: readonly number[] = []): Float32Array {
    const length = secondsToSample(CAPTURE_SECONDS);
    const seamSample = secondsToSample(AUDIBLE_SEAM);
    const live = Float32Array.from({ length }, (_, index) => {
        const position = (((index - seamSample) % loop.length) + loop.length) % loop.length;
        return loop[position]!;
    });
    for (const at of spikesAt) {
        live[secondsToSample(at)] = 0.9;
    }
    return live;
}

function seamExpectation(index: number) {
    return {
        kind: 'absent',
        id: `seam-${index}-no-discontinuities`,
        capture: 'live',
        event: 'discontinuities',
        aroundSeam: { reference: 'mix', firstSeamBeats: LOOP_BEATS, loopBeats: LOOP_BEATS, bpm: BPM, index, halfWidthSeconds: 0.05 },
    };
}

const SCENARIO = {
    schema: 'sourdaw.listening-scenario/v1',
    id: 'seam-alignment',
    description: 'Seams located by alignment with the export.',
    fixture: { kind: 'template', template: 'demo-amber-crumb' },
    steps: [
        { kind: 'setLoop', startBar: 1, endBar: 3 },
        { kind: 'capture', id: 'mix', capture: { kind: 'export', range: 'loop' } },
        { kind: 'capture', id: 'live', capture: { kind: 'loopback', seconds: CAPTURE_SECONDS } },
    ],
    expectations: [seamExpectation(1), seamExpectation(2)],
};

describe('seams located by alignment with the export', () => {
    let work: string;

    beforeEach(() => {
        work = mkdtempSync(join(tmpdir(), 'listen-seam-'));
    });

    afterEach(() => {
        rmSync(work, { recursive: true, force: true });
    });

    function analyze(live: Float32Array, exported: Float32Array, scenario: object = SCENARIO) {
        const scenarioPath = join(work, 'scenario.json');
        const livePath = join(work, 'live.wav');
        const mixPath = join(work, 'mix.wav');
        writeFileSync(scenarioPath, JSON.stringify(scenario));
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
        const written = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
        return { analysis, written };
    }

    it('places each seam where the export opening resumes, not at Play plus whole beats', () => {
        const loop = exportLoop();

        const { analysis } = analyze(liveLoop(loop), loop);

        const [first, second] = analysis.seams;
        expect(first!.predictedSeconds).toBeCloseTo(PREDICTED_SEAM, 6);
        expect(Math.abs(first!.seconds! - AUDIBLE_SEAM)).toBeLessThanOrEqual(0.001);
        expect(Math.abs(second!.seconds! - (AUDIBLE_SEAM + LOOP_SECONDS))).toBeLessThanOrEqual(0.001);
        expect(first!.correlation).toBeGreaterThan(0.9);
        expect(analysis.results.map((result) => result.status)).toEqual(['pass', 'pass']);
    });

    it('fails a jump 20 ms after the aligned seam', () => {
        const loop = exportLoop();

        const { analysis } = analyze(liveLoop(loop, [AUDIBLE_SEAM + 0.02]), loop);

        expect(analysis.results[0]).toMatchObject({ status: 'fail' });
        expect(analysis.results[1]).toMatchObject({ status: 'pass' });
        expect(analysis.exitCode).toBe(1);
    });

    it('does not blame the seam for a jump at the predicted time, and lists it as a live-only hit', () => {
        const loop = exportLoop();

        const { analysis, written } = analyze(liveLoop(loop, [PREDICTED_SEAM]), loop);

        expect(analysis.results.map((result) => result.status)).toEqual(['pass', 'pass']);
        expect(analysis.unclassifiedHits).toEqual([
            expect.objectContaining({ exportCheck: 'live-only', exportSeconds: expect.closeTo(3.75, 3) }),
        ]);
        expect(Math.abs(analysis.unclassifiedHits[0]!.timeSeconds - PREDICTED_SEAM)).toBeLessThanOrEqual(0.001);
        expect(written.unclassifiedHits).toHaveLength(1);
        expect(written.seams).toHaveLength(2);
    });

    it('cross-checks a hit against the export at the same musical position', () => {
        const loop = exportLoop([1]);

        const { analysis } = analyze(liveLoop(loop, [AUDIBLE_SEAM + 2.5]), loop);

        const checks = analysis.unclassifiedHits.map((hit) => [hit.exportCheck, Number(hit.exportSeconds!.toFixed(2))]);
        // The export spike at 1 s plays live in every pass (1.75, 5.75 and 9.75 s, the first one
        // before seam 1); the spike 2.5 s after seam 1 (7.25 s) is live only.
        expect(checks).toEqual([
            ['export-hit', 1],
            ['export-hit', 1],
            ['live-only', 2.5],
            ['export-hit', 1],
        ]);
    });

    it('fails closed with INCONCLUSIVE when the live audio does not match the export', () => {
        const unrelated = noise(CAPTURE_SECONDS, 0.02, 99);

        const { analysis } = analyze(unrelated, exportLoop());

        expect(analysis.seams[0]!.correlation!).toBeLessThan(SEAM_MIN_CORRELATION);
        for (const result of analysis.results) {
            expect(result).toMatchObject({ status: 'fail', message: expect.stringContaining('INCONCLUSIVE') });
        }
        expect(analysis.exitCode).toBe(1);
    });

    it('fails closed when no export was supplied to locate the seams', () => {
        const scenarioPath = join(work, 'scenario.json');
        const livePath = join(work, 'live.wav');
        writeFileSync(scenarioPath, JSON.stringify(SCENARIO));
        writeFileSync(livePath, writeWav({ sampleRate: SAMPLE_RATE, channels: [liveLoop(exportLoop())], format: 'float32' }));

        const analysis = analyzeCaptureFile(
            {
                input: livePath,
                out: join(work, 'out'),
                reference: null,
                referenceCapture: null,
                scenario: scenarioPath,
                capture: 'live',
                title: null,
            },
            { playStartSeconds: PLAY_SECONDS }
        );

        expect(analysis.results.map((result) => result.status)).toEqual(['fail', 'fail']);
        expect(analysis.results[0]!.message).toContain('INCONCLUSIVE');
    });
});

describe('seam window validation', () => {
    it('requires the seam reference to be a declared capture other than the one checked', () => {
        const undeclared = parseScenario({
            ...SCENARIO,
            expectations: [{ ...seamExpectation(1), aroundSeam: { ...seamExpectation(1).aroundSeam, reference: 'other' } }],
        });
        const self = parseScenario({
            ...SCENARIO,
            expectations: [{ ...seamExpectation(1), aroundSeam: { ...seamExpectation(1).aroundSeam, reference: 'live' } }],
        });

        expect(undeclared.ok).toBe(false);
        expect(self.ok).toBe(false);
        expect(parseScenario(SCENARIO).ok).toBe(true);
    });

    it('declares an export reference and 50 ms seam windows in the live pilots', () => {
        for (const name of ['amber-crumb-wrap', 'amber-crumb-loop-seam']) {
            const path = join(process.cwd(), 'scripts', 'listening', 'scenarios', `${name}.json`);
            const parsed = parseScenario(JSON.parse(readFileSync(path, 'utf8')));
            if (!parsed.ok) {
                throw new Error(parsed.errors.join('; '));
            }
            const windows = parsed.scenario.expectations.flatMap((entry) =>
                entry.kind === 'absent' && entry.aroundSeam !== undefined ? [entry.aroundSeam] : []
            );

            expect(windows.length).toBeGreaterThan(0);
            for (const window of windows) {
                expect(window).toMatchObject({ reference: 'mix', halfWidthSeconds: 0.05 });
            }
        }
    });
});
