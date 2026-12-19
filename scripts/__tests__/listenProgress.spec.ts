import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRunProgress, formatStepLine } from '../listening/runner/runProgress.ts';
import { createRunRecord, recordStep, type RunRecord, type StepRecord } from '../listening/runner/runRecord.ts';

function freshRecord(): RunRecord {
    return createRunRecord({
        scenarioId: 'progress-probe',
        scenarioPath: '/scenarios/progress-probe.json',
        scenarioSha256: 'abc',
        laneHead: 'deadbeef',
        buildInputs: [],
        lockPath: '/locks/live.lock',
    });
}

/** The steps array of the run.json on disk, checked to be an array and left untyped for the assertions. */
function readRunSteps(runDir: string): unknown[] {
    const parsed: unknown = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || !('steps' in parsed) || !Array.isArray(parsed.steps)) {
        throw new Error('run.json has no steps array');
    }
    return parsed.steps;
}

describe('run progress', () => {
    let runDir = '';
    const printed: string[] = [];

    beforeEach(() => {
        runDir = mkdtempSync(join(tmpdir(), 'listen-progress-'));
        printed.length = 0;
    });

    afterEach(() => {
        rmSync(runDir, { recursive: true, force: true });
    });

    it('prints the start and writes run.json while a step is still running', async () => {
        const record = freshRecord();
        const progress = createRunProgress(runDir, record, (line) => printed.push(line));
        const observed: { printed: string[]; steps: unknown[] } = { printed: [], steps: [] };

        await recordStep(record, progress, 'capture', 'capture "mix-a" (export)', () => {
            observed.printed = [...printed];
            observed.steps = readRunSteps(runDir);
            return Promise.resolve({ ok: true });
        });

        expect(observed.printed).toEqual([expect.stringMatching(/progress-probe step 0 start: capture "mix-a"/u)]);
        expect(observed.steps).toEqual([
            expect.objectContaining({ index: 0, kind: 'capture', finishedAt: null, error: null }),
        ]);
    });

    it('prints the end and rewrites run.json with the finished step', async () => {
        const record = freshRecord();
        const progress = createRunProgress(runDir, record, (line) => printed.push(line));

        await recordStep(record, progress, 'loopOff', 'loopOff', () => Promise.resolve({ loopEnabled: false }));

        expect(printed).toEqual([
            expect.stringMatching(/step 0 start: loopOff$/u),
            expect.stringMatching(/step 0 ok after \d+\.\d s: loopOff$/u),
        ]);
        expect(readRunSteps(runDir)).toEqual([
            expect.objectContaining({ finishedAt: expect.any(String), detail: { loopEnabled: false } }),
        ]);
    });

    it('records and prints a failing step, then rethrows its error', async () => {
        const record = freshRecord();
        const progress = createRunProgress(runDir, record, (line) => printed.push(line));

        await expect(
            recordStep(record, progress, 'seek', 'seek bar 73', () => Promise.reject(new Error('ruler missing')))
        ).rejects.toThrow('ruler missing');

        expect(printed[1]).toMatch(/step 0 FAILED after \d+\.\d s: seek bar 73: ruler missing$/u);
        expect(readRunSteps(runDir)).toEqual([
            expect.objectContaining({ error: 'ruler missing', finishedAt: expect.any(String) }),
        ]);
    });

    it('records a step whose body throws before returning a promise', async () => {
        const record = freshRecord();
        const progress = createRunProgress(runDir, record, (line) => printed.push(line));

        await expect(
            recordStep(record, progress, 'play', 'play', () => {
                throw new Error('no transport');
            })
        ).rejects.toThrow('no transport');

        expect(readRunSteps(runDir)).toEqual([expect.objectContaining({ error: 'no transport' })]);
    });

    it('appends every line to progress.log by default, which a guarded run can be read from', async () => {
        const record = freshRecord();
        const progress = createRunProgress(runDir, record);

        await recordStep(record, progress, 'loopOff', 'loopOff', () => Promise.resolve(null));
        progress.note('analysis finished');

        expect(readFileSync(join(runDir, 'progress.log'), 'utf8').trimEnd().split('\n')).toEqual([
            expect.stringMatching(/step 0 start: loopOff$/u),
            expect.stringMatching(/step 0 ok after \d+\.\d s: loopOff$/u),
            expect.stringMatching(/progress-probe analysis finished$/u),
        ]);
    });

    it('prints notes with the elapsed run time and the scenario id', () => {
        const record = freshRecord();
        const progress = createRunProgress(runDir, record, (line) => printed.push(line));

        progress.note('export "mix-a": 42% after 30 s');

        expect(printed).toEqual([
            expect.stringMatching(/^\[\+\d+\.\d s\] progress-probe export "mix-a": 42% after 30 s$/u),
        ]);
    });
});

describe('step lines', () => {
    const base: StepRecord = {
        index: 3,
        kind: 'capture',
        description: 'capture "live" (loopback)',
        startedAt: '2026-12-18T10:00:00.000Z',
        finishedAt: null,
        durationMs: 0,
        detail: null,
        error: null,
    };

    it('names a running step as started', () => {
        expect(formatStepLine('w1', base, 'start')).toBe('w1 step 3 start: capture "live" (loopback)');
    });

    it('gives the duration of a finished step in seconds', () => {
        expect(formatStepLine('w1', { ...base, durationMs: 203_600 }, 'end')).toBe(
            'w1 step 3 ok after 203.6 s: capture "live" (loopback)'
        );
    });
});
