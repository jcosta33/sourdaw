import { afterEach, describe, expect, it, vi } from 'vitest';

import { HarnessError, RecoveryRefusal } from '../listening/runner/harnessError.ts';
import { prepareHost } from '../listening/runner/hostPreparation.ts';
import { createLiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { runListenRun } from '../listening/runner/runListenRun.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';
import { describeProblems, finalExitCode, runScenarioFile } from '../listening/runner/runScenario.ts';

// The scenario runner is the real seam of the batch; its defining module is mocked so the batch
// loop runs without a launch, a lock or a device.
vi.mock('../listening/runner/runScenario.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/runScenario.ts')>()),
    runScenarioFile: vi.fn(),
}));

function newRecord() {
    return createRunRecord({
        scenarioId: 'refusal',
        scenarioPath: 'refusal.json',
        scenarioSha256: '0'.repeat(64),
        laneHead: 'head',
        buildInputs: [],
        lockPath: 'lock',
        restorePath: 'restore',
    });
}

function wiringThatRefuses(record: ReturnType<typeof newRecord>, error: Error): () => void {
    return () => {
        createLiveWiring(
            {
                record,
                runDir: 'run',
                scenarioId: 'refusal',
                appMarker: '/lane/electron/out/main.js',
                lock: { path: 'lock', tookOverStale: null, release: () => undefined },
                restorePath: 'restore',
            },
            {
                prepare: () => {
                    throw error;
                },
            }
        );
    };
}

describe('a run refused at recovery or preparation (#8651)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });

    it('records outputHeld from the refusal and marks the run as refused at the start', () => {
        const held = newRecord();
        const notHeld = newRecord();

        expect(wiringThatRefuses(held, new RecoveryRefusal('old app alive', true))).toThrow('old app alive');
        expect(wiringThatRefuses(notHeld, new RecoveryRefusal('hold failed', false))).toThrow('hold failed');

        expect(held).toMatchObject({ outputHeld: true, refusedAtStart: true });
        expect(notHeld).toMatchObject({ outputHeld: false, refusedAtStart: true });
    });

    it('leaves a plain harness failure of preparation alone', () => {
        const record = newRecord();

        expect(wiringThatRefuses(record, new HarnessError('ps failed'))).toThrow('ps failed');

        expect(record).toMatchObject({ outputHeld: false, refusedAtStart: false });
    });

    it('reports the refusal itself, not an app tree that never existed, and exits 2', () => {
        const record = newRecord();
        record.outputHeld = true;
        record.refusedAtStart = true;
        record.failure = 'A previous live run left the default output on BlackHole 2ch; its runner is alive.';

        expect(describeProblems(record)).toBe(record.failure);
        expect(finalExitCode(record)).toBe(2);
    });

    it('names pnpm listen:restore when the output was not restored after a confirmed stop', () => {
        const record = newRecord();
        record.deviceRestore = { ok: false, readBack: 'BlackHole 2ch', error: null };

        expect(describeProblems(record)).toMatch(/not restored.*record stays.*pnpm listen:restore/u);
    });

    it('treats a start on BlackHole with no record as a held refusal', () => {
        const record = newRecord();

        const caught: { error: unknown } = { error: null };
        try {
            prepareHost(record, {
                recover: () => null,
                snapshot: () => ({ output: 'BlackHole 2ch', input: 'Built-in Microphone' }),
            });
        } catch (error) {
            caught.error = error;
        }

        expect(caught.error).toBeInstanceOf(RecoveryRefusal);
        expect(caught.error).toMatchObject({ outputHeld: true });
    });
});

describe('the batch stops on a held output (#8651)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });

    const outcome = (id: string, outputHeld: boolean) => ({
        scenarioId: id,
        runDir: null,
        exitCode: 2 as const,
        failure: 'refused',
        outputHeld,
    });

    it('does not start the remaining scenarios after one refused with the output held', async () => {
        vi.mocked(runScenarioFile).mockResolvedValue(outcome('first', true));
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            errors.push(line);
        });

        const code = await runListenRun(['a.json', 'b.json', '--out', '/out']);

        expect(code).toBe(2);
        expect(runScenarioFile).toHaveBeenCalledTimes(1);
        expect(errors.join('\n')).toContain('remaining scenarios were not run');
    });

    it('goes on to the next scenario when the output is not held', async () => {
        vi.mocked(runScenarioFile).mockResolvedValue(outcome('first', false));
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await runListenRun(['a.json', 'b.json', '--out', '/out']);

        expect(runScenarioFile).toHaveBeenCalledTimes(2);
    });
});
