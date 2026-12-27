import { afterEach, describe, expect, it, vi } from 'vitest';

import { HarnessError, RecoveryRefusal } from '../listening/runner/harnessError.ts';
import { prepareHost } from '../listening/runner/hostPreparation.ts';
import { createLiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { runListenRun } from '../listening/runner/runListenRun.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';
import { describeProblems, finalExitCode, outcomeOf, runScenarioFile } from '../listening/runner/runScenario.ts';
import { renderSummary } from '../listening/runner/summary.ts';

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

function unexpectedCall(): never {
    throw new Error('a refused preparation must not reach the wiring');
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
                // Never reached; doubles so no default here can switch a device.
                install: () => () => undefined,
                switchOutput: unexpectedCall,
                restore: unexpectedCall,
                hold: unexpectedCall,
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
        expect(caught.error).toMatchObject({ outputHeld: true, noRecord: true });
    });

    it('records that the refusal had no record, so the run reports a manual reset', () => {
        const noRecord = newRecord();
        const other = newRecord();

        expect(wiringThatRefuses(noRecord, new RecoveryRefusal('no record', true, true))).toThrow('no record');
        expect(wiringThatRefuses(other, new RecoveryRefusal('old app alive', true))).toThrow('old app alive');

        expect(noRecord.refusedNoRecord).toBe(true);
        expect(other.refusedNoRecord).toBe(false);
    });
});

describe('a run whose hold failed or whose output is held (#8651)', () => {
    const unconfirmed = { root: 4242, members: [4242], survivors: [4243], confirmed: false, error: null };

    it('exits 2 and reports a failed hold truthfully, not as an output left on BlackHole', () => {
        const record = newRecord();
        record.appTree = unconfirmed;
        record.outputHeld = false;
        record.deviceRestore = { ok: false, readBack: 'Built-in Speakers', error: null };

        expect(finalExitCode(record)).toBe(2);
        const message = describeProblems(record) ?? '';
        expect(message).toContain('hold on BlackHole 2ch FAILED (read back "Built-in Speakers")');
        expect(message).toContain('may be audible');
        expect(message).not.toContain('was left on BlackHole');
    });

    it('still says the output was left on BlackHole when the hold read back', () => {
        const record = newRecord();
        record.appTree = unconfirmed;
        record.outputHeld = true;
        record.deviceRestore = { ok: true, readBack: 'BlackHole 2ch', error: null };

        expect(finalExitCode(record)).toBe(2);
        expect(describeProblems(record)).toContain('the default output was left on BlackHole 2ch');
    });

    it('builds the batch outcome from the record, stopping the batch while sound could follow', () => {
        const held = newRecord();
        held.exitCode = 2;
        held.failure = 'held';
        held.outputHeld = true;
        const failedHold = newRecord();
        failedHold.appTree = unconfirmed;
        const clean = newRecord();
        clean.exitCode = 0;

        expect(outcomeOf(held, '/runs/held')).toEqual({
            scenarioId: 'refusal',
            runDir: '/runs/held',
            exitCode: 2,
            failure: 'held',
            outputHeld: true,
            outputStop: 'held',
        });
        expect(outcomeOf(failedHold, null)).toMatchObject({
            runDir: null,
            exitCode: 2,
            outputHeld: true,
            outputStop: 'not-confirmed-held',
        });
        const noRecord = newRecord();
        noRecord.refusedAtStart = true;
        noRecord.outputHeld = true;
        noRecord.refusedNoRecord = true;
        expect(outcomeOf(noRecord, null)).toMatchObject({ outputHeld: true, outputStop: 'manual-reset' });
        const refusedFailedHold = newRecord();
        refusedFailedHold.refusedAtStart = true;
        refusedFailedHold.outputHeld = false;
        expect(outcomeOf(refusedFailedHold, null)).toMatchObject({ outputHeld: true });
        expect(outcomeOf(clean, '/runs/clean')).toMatchObject({ exitCode: 0, failure: null, outputHeld: false });
    });
});

describe('the summary names why the output is held and how to restore it (#8651)', () => {
    const unconfirmed = { root: 4242, members: [4242], survivors: [4243], confirmed: false, error: null };
    const held = { ok: true, readBack: 'BlackHole 2ch', error: null };

    it('says the start was refused, no app was launched, and names the restore command', () => {
        const record = newRecord();
        record.outputHeld = true;
        record.refusedAtStart = true;
        record.deviceRestore = held;

        const line = renderSummary(record)
            .split('\n')
            .find((text) => text.startsWith('- Restore:'));

        expect(line).toContain('because recovery or preparation refused the start');
        expect(line).toContain('no app was launched');
        expect(line).toContain('pnpm listen:restore');
        expect(line).not.toContain("app's processes were not confirmed gone");
    });

    it.each([
        ['a failed hold', { ok: false, readBack: 'Built-in Speakers', error: null }],
        ['no hold attempted', null],
    ])('says the output is not confirmed held when a refused start left %s', (_name, deviceRestore) => {
        const record = newRecord();
        record.refusedAtStart = true;
        record.outputHeld = false;
        record.deviceRestore = deviceRestore;
        record.failure = 'refused; the output is NOT confirmed held.';

        const line = renderSummary(record)
            .split('\n')
            .find((text) => text.startsWith('- Restore:'));

        expect(line).toContain('the output is not confirmed held on BlackHole 2ch');
        expect(line).toContain('so it may be audible');
        expect(line).toContain('pnpm listen:restore');
        expect(line).not.toContain('HELD');
        expect(line).not.toContain('hold on BlackHole 2ch FAILED');
        expect(describeProblems(record)).toContain('NOT confirmed held');
    });

    it('tells the user to set the real output by hand, not to restore, when there was no record', () => {
        const record = newRecord();
        record.refusedAtStart = true;
        record.outputHeld = true;
        record.refusedNoRecord = true;

        const line = renderSummary(record)
            .split('\n')
            .find((text) => text.startsWith('- Restore:'));

        expect(line).toContain('no pending-restore record says what to restore');
        expect(line).toContain('Set the real output by hand');
        expect(line).toContain('has nothing to restore');
        expect(line).not.toContain('HELD');
    });

    it('says the app processes were not confirmed gone, and names the restore command', () => {
        const record = newRecord();
        record.outputHeld = true;
        record.appTree = unconfirmed;
        record.deviceRestore = held;

        const line = renderSummary(record)
            .split('\n')
            .find((text) => text.startsWith('- Restore:'));

        expect(line).toContain("because the app's processes were not confirmed gone");
        expect(line).toContain('pnpm listen:restore');
        expect(line).not.toContain('refused the start');
    });
});

describe('a watchdog restore that a later settle overturns (#8651)', () => {
    const unconfirmed = { root: 4242, members: [4242], survivors: [4243], confirmed: false, error: null };

    it('reports the held output, not the watchdog claim that the output was restored', () => {
        const record = newRecord();
        record.watchdog = {
            trippedAt: '2026-01-01T00:00:00.000Z',
            observedOutput: 'Mac mini Speakers',
            expectedOutput: 'BlackHole 2ch',
            tree: { root: 4242, members: [4242], survivors: [], confirmed: true, error: null },
            outputHeld: false,
            restore: { ok: true, readBack: 'Built-in Speakers', error: null },
            inputReadBack: 'Built-in Microphone',
            inputError: null,
            message:
                'The default output changed to "Mac mini Speakers" during the run; the app tree was killed, then the output was restored to "Built-in Speakers" (read back ok).',
        };
        record.appTree = unconfirmed;
        record.outputHeld = true;
        record.deviceRestore = { ok: true, readBack: 'BlackHole 2ch', error: null };

        const message = describeProblems(record) ?? '';

        expect(finalExitCode(record)).toBe(2);
        expect(message).toContain('the default output was left on BlackHole 2ch');
        expect(message).toContain('pnpm listen:restore');
        expect(message).toContain('Mac mini Speakers');
        expect(message).not.toContain('restored');
    });

    it('reports the restore, citing the read-back, when the watchdog held and the settle then restored', () => {
        const record = newRecord();
        record.watchdog = {
            trippedAt: '2026-01-01T00:00:00.000Z',
            observedOutput: 'Mac mini Speakers',
            expectedOutput: 'BlackHole 2ch',
            tree: unconfirmed,
            outputHeld: true,
            restore: { ok: true, readBack: 'BlackHole 2ch', error: null },
            inputReadBack: null,
            inputError: null,
            message: 'tripped and held on "BlackHole 2ch"',
        };
        record.appTree = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };
        record.outputHeld = false;
        record.deviceRestore = { ok: true, readBack: 'Built-in Speakers', error: null };

        const message = describeProblems(record) ?? '';

        expect(message).toContain('restored the default output (read back "Built-in Speakers")');
        expect(message).toContain('Mac mini Speakers');
        expect(message).not.toBe(record.watchdog.message);
        expect(message).not.toContain('tripped and held');
    });

    it('does not claim a restore when the watchdog held and the later settle could not restore', () => {
        const record = newRecord();
        record.watchdog = {
            trippedAt: '2026-01-01T00:00:00.000Z',
            observedOutput: 'Mac mini Speakers',
            expectedOutput: 'BlackHole 2ch',
            tree: unconfirmed,
            outputHeld: true,
            restore: { ok: true, readBack: 'BlackHole 2ch', error: null },
            inputReadBack: null,
            inputError: null,
            message: 'tripped and held',
        };
        record.appTree = unconfirmed;
        record.outputHeld = false;
        record.deviceRestore = { ok: false, readBack: 'Built-in Speakers', error: null };

        const message = describeProblems(record) ?? '';

        expect(message).toContain('hold on BlackHole 2ch FAILED');
        expect(message).not.toContain('restored the default output');
    });

    const heldTrip = {
        trippedAt: '2026-01-01T00:00:00.000Z',
        observedOutput: 'Mac mini Speakers',
        expectedOutput: 'BlackHole 2ch',
        tree: unconfirmed,
        outputHeld: true,
        restore: { ok: true, readBack: 'BlackHole 2ch', error: null },
        inputReadBack: null,
        inputError: null,
        message: 'tripped and held',
    };

    it('states the settle outcome and only names the trip when the watchdog also held the output', () => {
        const record = newRecord();
        record.watchdog = heldTrip;
        record.outputHeld = true;
        record.appTree = unconfirmed;
        record.deviceRestore = { ok: true, readBack: 'BlackHole 2ch', error: null };

        const message = describeProblems(record) ?? '';

        expect(message).toContain('left on BlackHole 2ch');
        expect(message).toContain('The output watchdog tripped on "Mac mini Speakers" during the run.');
        expect(message).not.toContain('tripped and held');
    });

    it('keeps the watchdog message only when no settle result was recorded at all', () => {
        const record = newRecord();
        record.watchdog = heldTrip;

        expect(record.deviceRestore).toBeNull();
        expect(describeProblems(record)).toBe('tripped and held');
    });
});

describe('the batch stops on a held output (#8651)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });

    /** The batch's console text after one run that ended as `record` says; asserts the batch stopped. */
    async function runStoppedBy(record: ReturnType<typeof newRecord>): Promise<string> {
        record.exitCode = 2;
        record.failure = 'refused';
        vi.mocked(runScenarioFile).mockResolvedValue(outcomeOf(record, null));
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            errors.push(line);
        });

        const code = await runListenRun(['a.json', 'b.json', '--out', '/out']);

        expect(code).toBe(2);
        expect(runScenarioFile).toHaveBeenCalledTimes(1);
        return errors.join('\n');
    }

    it('says the output is held, and to run the restore command, after one refused with the output held', async () => {
        const record = newRecord();
        record.refusedAtStart = true;
        record.outputHeld = true;

        const text = await runStoppedBy(record);

        expect(text).toContain('The default output is held on BlackHole; the remaining scenarios were not run.');
        expect(text).toContain('run `pnpm listen:restore`');
        expect(text).not.toContain('may be audible');
    });

    it('says to mute it after a start refused with a failed hold, which may be audible', async () => {
        const record = newRecord();
        record.refusedAtStart = true;
        record.outputHeld = false;

        const text = await runStoppedBy(record);

        expect(text).toContain('not confirmed held on BlackHole and may be audible: mute it');
        expect(text).toContain('run `pnpm listen:restore`');
        expect(text).not.toContain('is held on BlackHole');
    });

    it('says to mute it after an app tree not confirmed gone whose hold did not read back', async () => {
        const record = newRecord();
        record.appTree = { root: 4242, members: [4242], survivors: [4243], confirmed: false, error: null };

        const text = await runStoppedBy(record);

        expect(text).toContain('may be audible: mute it');
    });

    it('says to set the real output by hand, not to restore, when it read BlackHole with no record', async () => {
        const record = newRecord();
        record.refusedAtStart = true;
        record.outputHeld = true;
        record.refusedNoRecord = true;

        const text = await runStoppedBy(record);

        expect(text).toContain('Set the real output by hand');
        expect(text).toContain('has nothing to restore');
        expect(text).not.toContain('Once no app process of that run');
        expect(text).not.toContain('is held on BlackHole');
    });

    it('goes on to the next scenario when the output is not held', async () => {
        const clean = newRecord();
        clean.exitCode = 0;
        vi.mocked(runScenarioFile).mockResolvedValue(outcomeOf(clean, null));
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await runListenRun(['a.json', 'b.json', '--out', '/out']);

        expect(runScenarioFile).toHaveBeenCalledTimes(2);
    });
});
