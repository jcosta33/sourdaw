import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
        restorePath: '/locks/live.restore.json',
    });
}

/** The steps array of the run record on disk, checked to be an array and left untyped for the assertions. */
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

    it('appends every line to progress.log and mirrors it to the console by default', async () => {
        const record = freshRecord();
        const progress = createRunProgress(runDir, record);
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await recordStep(record, progress, 'loopOff', 'loopOff', () => Promise.resolve(null));
            progress.note('analysis finished');

            const lines = readFileSync(join(runDir, 'progress.log'), 'utf8').trimEnd().split('\n');
            expect(lines).toEqual([
                expect.stringMatching(/step 0 start: loopOff$/u),
                expect.stringMatching(/step 0 ok after \d+\.\d s: loopOff$/u),
                expect.stringMatching(/progress-probe analysis finished$/u),
            ]);
            expect(log.mock.calls).toEqual(lines.map((line) => [line]));
        } finally {
            log.mockRestore();
        }
    });

    it('numbers two steps in order and prints each end with the recorded duration', async () => {
        const record = freshRecord();
        vi.useFakeTimers();
        vi.setSystemTime(new Date(0));
        try {
            const progress = createRunProgress(runDir, record, (line) => printed.push(line));

            await recordStep(record, progress, 'first', 'first step', () => {
                vi.advanceTimersByTime(1500);
                return Promise.resolve(null);
            });
            await recordStep(record, progress, 'second', 'second step', () => Promise.resolve(null));

            expect(record.steps.map((step) => step.index)).toEqual([0, 1]);
            expect(record.steps.map((step) => step.durationMs)).toEqual([1500, 0]);
            expect(printed[1]).toContain('step 0 ok after 1.5 s: first step');
            expect(printed[3]).toContain('step 1 ok after 0.0 s: second step');
        } finally {
            vi.useRealTimers();
        }
    });

    it('records the step and rethrows the progress error when the start write fails, without running the body', async () => {
        const record = freshRecord();
        const failure = new Error('progress.log is unwritable');
        let ran = false;
        const progress = {
            step: () => {
                throw failure;
            },
            note: () => undefined,
        };

        await expect(
            recordStep(record, progress, 'capture', 'capture "mix-a"', () => {
                ran = true;
                return Promise.resolve(null);
            })
        ).rejects.toBe(failure);

        expect(ran).toBe(false);
        expect(record.steps).toEqual([
            expect.objectContaining({ finishedAt: expect.any(String), error: 'progress.log is unwritable' }),
        ]);
        const [entry] = record.steps;
        if (entry === undefined) {
            throw new Error('the start write failure left no step record');
        }
        expect(entry.finishedAt).not.toBeNull();
        expect(typeof entry.durationMs).toBe('number');
        expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('rethrows the original body error when the end progress write also fails', async () => {
        const record = freshRecord();
        const bodyFailure = new Error('ruler missing');
        const progress = {
            step: (_entry: StepRecord, phase: 'start' | 'end') => {
                if (phase === 'end') {
                    throw new Error('progress.log is unwritable');
                }
            },
            note: () => undefined,
        };

        await expect(
            recordStep(record, progress, 'seek', 'seek bar 73', () => Promise.reject(bodyFailure))
        ).rejects.toBe(bodyFailure);

        const [entry] = record.steps;
        if (entry === undefined) {
            throw new Error('the failed step was not recorded');
        }
        expect(entry.error).toBe('ruler missing');
    });

    it('surfaces the end progress write error when the step body succeeded', async () => {
        const record = freshRecord();
        const writeFailure = new Error('progress.log is unwritable');
        const progress = {
            step: (_entry: StepRecord, phase: 'start' | 'end') => {
                if (phase === 'end') {
                    throw writeFailure;
                }
            },
            note: () => undefined,
        };

        await expect(
            recordStep(record, progress, 'loopOff', 'loopOff', () => Promise.resolve({ loopEnabled: false }))
        ).rejects.toBe(writeFailure);

        expect(record.steps[0]).toEqual(expect.objectContaining({ error: null, detail: { loopEnabled: false } }));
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

    it('collapses a multiline error to one line', () => {
        const line = formatStepLine(
            'w1',
            { ...base, durationMs: 1200, error: 'first line\nsecond line\r\n  third\tline' },
            'end'
        );
        expect(line).toBe('w1 step 3 FAILED after 1.2 s: capture "live" (loopback): first line second line third line');
        expect(line).not.toContain('\n');
    });
});
