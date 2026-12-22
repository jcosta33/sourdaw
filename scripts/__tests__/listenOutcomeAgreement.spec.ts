import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { recordEmergency } from '../listening/runner/emergencyRecord.ts';
import { runListenRun } from '../listening/runner/runListenRun.ts';
import { createRunRecord, outputOutcomeOf, type OutputOutcome, type RunRecord } from '../listening/runner/runRecord.ts';
import { describeProblems, outcomeOf, runScenarioFile } from '../listening/runner/runScenario.ts';
import { renderSummary } from '../listening/runner/summary.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';
import type { EmergencyOutcome } from '../listening/runner/deviceSession.ts';

// The batch loop runs without a launch, a lock or a device; only its console text is observed.
vi.mock('../listening/runner/runScenario.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/runScenario.ts')>()),
    runScenarioFile: vi.fn(),
}));

const GONE: TreeStop = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };
const ALIVE: TreeStop = { root: 4242, members: [4242, 4243], survivors: [4243], confirmed: false, error: null };
const RESTORED = { ok: true, readBack: 'Built-in Speakers', error: null };
const HOLD_READ_BACK = { ok: true, readBack: 'BlackHole 2ch', error: null };
const HOLD_FAILED = { ok: false, readBack: 'Built-in Speakers', error: null };

function newRecord(): RunRecord {
    return createRunRecord({
        scenarioId: 'agreement',
        scenarioPath: 'agreement.json',
        scenarioSha256: '0'.repeat(64),
        laneHead: 'head',
        buildInputs: [],
        lockPath: 'lock',
        restorePath: 'restore',
    });
}

function withTrip(record: RunRecord, outputHeld: boolean, message: string): RunRecord {
    record.watchdog = {
        trippedAt: '2026-01-01T00:00:00.000Z',
        observedOutput: 'Mac mini Speakers',
        expectedOutput: 'BlackHole 2ch',
        tree: outputHeld ? ALIVE : GONE,
        outputHeld,
        restore: outputHeld ? HOLD_READ_BACK : RESTORED,
        inputReadBack: null,
        inputError: null,
        message,
    };
    return record;
}

const RESTORE_FAILED = { ok: false, readBack: 'BlackHole 2ch', error: null };
const TRIP_HOLD_FAILED =
    'The default output changed to "Mac mini Speakers"; the app tree was not confirmed gone, then the hold on "BlackHole 2ch" FAILED, so the output may be audible.';

/** A watchdog whose own hold did not read back; a later settle decides what the run reports. */
function withFailedHoldTrip(record: RunRecord): RunRecord {
    withTrip(record, false, TRIP_HOLD_FAILED);
    Object.assign(record.watchdog ?? {}, { tree: ALIVE, restore: HOLD_FAILED });
    return record;
}

const TRIP_RESTORED =
    'The default output changed to "Mac mini Speakers"; the app tree was killed, then the output was restored to "Built-in Speakers" (read back ok).';
const TRIP_HELD =
    'The default output changed to "Mac mini Speakers"; the app tree was not confirmed gone, then the output was held on "BlackHole 2ch" (read back ok).';
const REFUSED_HELD =
    'A previous live run left the default output on BlackHole 2ch; the output stays held on BlackHole 2ch. Run `pnpm listen:restore`.';
const REFUSED_AUDIBLE =
    'A previous live run left the default output on BlackHole 2ch; the output is NOT confirmed held on BlackHole 2ch and may be audible: mute it, then run `pnpm listen:restore`.';
const REFUSED_NO_RECORD =
    'The default output is already BlackHole 2ch and no pending-restore record says what to restore. Set the real output device by hand once no app process of an earlier run is alive (`pnpm listen:restore` has nothing to restore), then run again.';

/** `cause` is what the failure text must still say about why the run failed, beside the outcome. */
type Row = { name: string; cls: OutputOutcome; build: () => RunRecord; cause?: RegExp };

const HELD_ADVICE =
    'Once no app process of that run is alive, run `pnpm listen:restore`; if it refuses, follow its message.';

/** Every outcome that ends a run, built the way the runner would leave the record. */
const ROWS: Row[] = [
    {
        name: 'normal restore',
        cls: 'restored',
        build: () => Object.assign(newRecord(), { appTree: GONE, deviceRestore: RESTORED, exitCode: 0 }),
    },
    {
        name: 'settle held',
        cls: 'held',
        build: () =>
            Object.assign(newRecord(), {
                appTree: ALIVE,
                outputHeld: true,
                deviceRestore: HOLD_READ_BACK,
                exitCode: 2,
            }),
    },
    {
        name: 'settle hold failed',
        cls: 'not-confirmed-held',
        build: () => Object.assign(newRecord(), { appTree: ALIVE, deviceRestore: HOLD_FAILED, exitCode: 2 }),
    },
    {
        name: 'refused start, held',
        cls: 'held',
        build: () =>
            Object.assign(newRecord(), { refusedAtStart: true, outputHeld: true, failure: REFUSED_HELD, exitCode: 2 }),
    },
    {
        name: 'refused start, failed hold',
        cls: 'not-confirmed-held',
        build: () =>
            Object.assign(newRecord(), {
                refusedAtStart: true,
                deviceRestore: HOLD_FAILED,
                failure: REFUSED_AUDIBLE,
                exitCode: 2,
            }),
    },
    {
        name: 'refused start, no hold attempted',
        cls: 'not-confirmed-held',
        build: () => Object.assign(newRecord(), { refusedAtStart: true, failure: REFUSED_AUDIBLE, exitCode: 2 }),
    },
    {
        name: 'refused start, BlackHole with no record',
        cls: 'manual-reset',
        build: () =>
            Object.assign(newRecord(), {
                refusedAtStart: true,
                refusedNoRecord: true,
                outputHeld: true,
                failure: REFUSED_NO_RECORD,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog restored, settle restored',
        cls: 'restored',
        build: () =>
            Object.assign(withTrip(newRecord(), false, TRIP_RESTORED), {
                appTree: GONE,
                deviceRestore: RESTORED,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog restored, settle held',
        cls: 'held',
        build: () =>
            Object.assign(withTrip(newRecord(), false, TRIP_RESTORED), {
                appTree: ALIVE,
                outputHeld: true,
                deviceRestore: HOLD_READ_BACK,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog restored, settle unconfirmed with hold failed',
        cls: 'not-confirmed-held',
        build: () =>
            Object.assign(withTrip(newRecord(), false, TRIP_RESTORED), {
                appTree: ALIVE,
                deviceRestore: HOLD_FAILED,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog held, settle restored',
        cls: 'restored',
        build: () =>
            Object.assign(withTrip(newRecord(), true, TRIP_HELD), {
                appTree: GONE,
                deviceRestore: RESTORED,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog held, settle threw',
        cls: 'held',
        build: () =>
            Object.assign(withTrip(newRecord(), true, TRIP_HELD), {
                appTree: null,
                outputHeld: true,
                deviceRestore: null,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog held, settle held',
        cls: 'held',
        build: () =>
            Object.assign(withTrip(newRecord(), true, TRIP_HELD), {
                appTree: ALIVE,
                outputHeld: true,
                deviceRestore: HOLD_READ_BACK,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog held, settle restore failed',
        cls: 'restore-failed',
        build: () =>
            Object.assign(withTrip(newRecord(), true, TRIP_HELD), {
                appTree: GONE,
                deviceRestore: RESTORE_FAILED,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog held, settle hold failed',
        cls: 'not-confirmed-held',
        build: () =>
            Object.assign(withTrip(newRecord(), true, TRIP_HELD), {
                appTree: ALIVE,
                deviceRestore: HOLD_FAILED,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog hold failed, settle restored',
        cls: 'restored',
        build: () =>
            Object.assign(withFailedHoldTrip(newRecord()), {
                appTree: GONE,
                deviceRestore: RESTORED,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog hold failed, settle held',
        cls: 'held',
        build: () =>
            Object.assign(withFailedHoldTrip(newRecord()), {
                appTree: ALIVE,
                outputHeld: true,
                deviceRestore: HOLD_READ_BACK,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog hold failed, settle hold failed',
        cls: 'not-confirmed-held',
        build: () =>
            Object.assign(withFailedHoldTrip(newRecord()), {
                appTree: ALIVE,
                deviceRestore: HOLD_FAILED,
                exitCode: 2,
            }),
    },
    {
        name: 'watchdog restored, settle restore failed',
        cls: 'restore-failed',
        build: () =>
            Object.assign(withTrip(newRecord(), false, TRIP_RESTORED), {
                appTree: GONE,
                deviceRestore: RESTORE_FAILED,
                exitCode: 2,
            }),
    },
    {
        name: 'failed restore after a confirmed stop',
        cls: 'restore-failed',
        build: () =>
            Object.assign(newRecord(), {
                appTree: GONE,
                deviceRestore: { ok: false, readBack: 'BlackHole 2ch', error: null },
                exitCode: 2,
            }),
    },
    {
        name: 'failed restore after a drive failure',
        cls: 'restore-failed',
        build: () =>
            Object.assign(newRecord(), {
                appTree: GONE,
                deviceRestore: RESTORE_FAILED,
                failure: 'the export dialog never closed',
                exitCode: 2,
            }),
        cause: /^the export dialog never closed\. The default output was not restored;/u,
    },
    {
        name: 'failed restore after a progress failure',
        cls: 'restore-failed',
        build: () =>
            Object.assign(newRecord(), {
                appTree: GONE,
                deviceRestore: RESTORE_FAILED,
                failure: 'progress.log could not be appended.',
                exitCode: 2,
            }),
        cause: /^progress\.log could not be appended\. The default output was not restored;/u,
    },
    {
        name: 'failed restore after a failure that ends in a newline',
        cls: 'restore-failed',
        build: () =>
            Object.assign(newRecord(), {
                appTree: GONE,
                deviceRestore: RESTORE_FAILED,
                failure: 'locator.click: Timeout exceeded.\nCall log:\n  - waiting for the export button\n',
                exitCode: 2,
            }),
        cause: /waiting for the export button\. The default output was not restored;/u,
    },
    {
        name: 'watchdog held, drive failure, settle restore failed',
        cls: 'restore-failed',
        build: () =>
            Object.assign(withTrip(newRecord(), true, TRIP_HELD), {
                appTree: GONE,
                deviceRestore: RESTORE_FAILED,
                failure: 'the export dialog never closed',
                exitCode: 2,
            }),
        cause: /^the export dialog never closed\. The default output was not restored;/u,
    },
];

/** An outcome that does not stop the batch prints no headline. */
const NO_HEADLINE = /^$/u;

type Expectation = { headline: RegExp; line: RegExp; failure: RegExp; forbidden: RegExp };

/** What every surface must say for a classification, and what it must never say. */
const EXPECTED: Record<OutputOutcome, Expectation> = {
    held: {
        headline: /is held on BlackHole.*pnpm listen:restore/u,
        line: /HELD on BlackHole.*Once no app process of that run is alive, run `pnpm listen:restore`/u,
        failure: /held|left on BlackHole/u,
        forbidden: /may be audible|mute it|restored the default|FAILED/u,
    },
    restored: {
        headline: NO_HEADLINE,
        line: /^- Restore: ok \(read back/u,
        // No failure at all for a plain restore; a watchdog run states its restore.
        failure: /^$|restored/u,
        // Nothing may claim a hold, a failure or audibility; the neutral "watchdog tripped" fact has none.
        forbidden: /held|audible|failed|mute it|left on BlackHole|not restored|did not restore/iu,
    },
    'not-confirmed-held': {
        headline: /not confirmed held on BlackHole and may be audible: mute it.*pnpm listen:restore/u,
        line: /not confirmed held on BlackHole 2ch.*may be audible: mute it\. Once no app process of that run is alive, run `pnpm listen:restore`/u,
        failure: /(may be audible|NOT confirmed held).*mute/iu,
        forbidden: /HELD on|was left on BlackHole|restored the default/u,
    },
    'manual-reset': {
        headline: /Set the real output by hand once no app process of an earlier run is alive.*nothing to restore/u,
        line: /Set the real output by hand once no app process of an earlier run is alive.*nothing to restore/u,
        failure: /by hand/u,
        forbidden: /may be audible|HELD on|Once no app process of that run/u,
    },
    'restore-failed': {
        headline: NO_HEADLINE,
        line: /FAILED.*record stays.*pnpm listen:restore/u,
        failure: /not restored.*record stays.*pnpm listen:restore/u,
        forbidden: /HELD on|may be audible|mute it/u,
    },
};

/** The sentence a tripped watchdog adds; a run with no trip adds nothing, so any text matches. */
function tripSentence(record: RunRecord): RegExp {
    if (record.watchdog === null) {
        return /^/u;
    }
    return new RegExp(`\\. The output watchdog tripped on "${record.watchdog.observedOutput}" during the run\\.$`, 'u');
}

describe('every outcome reads the same on the batch headline, summary.md and run.json (#8651)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
    });

    async function headlineOf(record: RunRecord): Promise<string> {
        vi.mocked(runScenarioFile).mockResolvedValue(outcomeOf(record, null));
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((line: string) => {
            errors.push(line);
        });
        await runListenRun(['a.json', 'b.json', '--out', '/out']);
        return errors.join('\n');
    }

    it.each(ROWS)('$name', async ({ cls, build, cause }) => {
        const record = build();
        const expected = EXPECTED[cls];
        const headline = await headlineOf(record);
        const line =
            renderSummary(record)
                .split('\n')
                .map((text) => text.trim())
                .find((text) => text.startsWith('- Restore:')) ?? '';
        const failure = describeProblems(record);

        expect(outputOutcomeOf(record)).toBe(cls);
        // Only the held, not-confirmed-held and manual-reset outcomes stop the batch.
        expect(vi.mocked(runScenarioFile)).toHaveBeenCalledTimes(expected.headline === NO_HEADLINE ? 2 : 1);
        expect(headline).toMatch(expected.headline);
        expect(headline).not.toMatch(expected.forbidden);
        expect(line).toMatch(expected.line);
        expect(line).not.toMatch(expected.forbidden);
        expect(failure ?? '').toMatch(expected.failure);
        expect(failure ?? '').not.toMatch(expected.forbidden);
        // A row with no cause of its own matches any text.
        expect(failure ?? '').toMatch(cause ?? /^/u);
        // A tripped watchdog is named as its own sentence, with the observed output, after a full stop.
        expect(failure ?? '').toMatch(tripSentence(record));
        expect(failure ?? '').not.toMatch(/[^.] The output watchdog tripped/u);
    });

    it.each(ROWS.filter(({ cls }) => cls === 'held' || cls === 'not-confirmed-held'))(
        '$name: gives the one restore advice and no reset by hand',
        async ({ build }) => {
            const record = build();
            const headline = await headlineOf(record);
            const line =
                renderSummary(record)
                    .split('\n')
                    .find((text) => text.startsWith('- Restore:')) ?? '';
            const failure = describeProblems(record) ?? '';

            // A refused start's failure text is the refusal itself, which knows its own next step.
            const advised = record.refusedAtStart ? [headline, line] : [headline, line, failure];
            for (const text of advised) {
                expect(text).toContain(HELD_ADVICE);
            }
            for (const text of [headline, line, failure]) {
                expect(text).not.toContain('by hand');
            }
        }
    );
});

describe('an emergency leaves run.json saying what happened to the output (#8651)', () => {
    const state: { directory: string } = { directory: '' };

    afterEach(() => {
        rmSync(state.directory, { recursive: true, force: true });
    });

    function interrupted(tree: TreeStop, settled: EmergencyOutcome['settled']) {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-outcome-agreement-'));
        const record = newRecord();
        recordEmergency(
            record,
            state.directory,
            join(state.directory, 'restore.json'),
            { runnerPid: process.pid, startedAt: record.startedAt },
            { reason: 'SIGTERM', tree, settled },
            () => undefined
        );
        const written: RunRecord = JSON.parse(readFileSync(join(state.directory, 'run.json'), 'utf8'));
        return { record, written };
    }

    it('records held with the unconfirmed tree, and never claims a restore', () => {
        const { record, written } = interrupted(ALIVE, { held: true, restore: HOLD_READ_BACK });

        expect(outputOutcomeOf(record)).toBe('held');
        expect(outputOutcomeOf(written)).toBe('held');
        expect(written).toMatchObject({ outputHeld: true, exitCode: 2, deviceRestore: HOLD_READ_BACK });
        expect(written.failure).toContain('interrupted (SIGTERM)');
        expect(written.failure).not.toMatch(/restored/u);
    });

    it('records restored with the confirmed tree, and never claims a hold', () => {
        const { record, written } = interrupted(GONE, { held: false, restore: RESTORED });

        expect(outputOutcomeOf(record)).toBe('restored');
        expect(outputOutcomeOf(written)).toBe('restored');
        expect(written).toMatchObject({ outputHeld: false, exitCode: 2, deviceRestore: RESTORED });
        expect(written.failure).not.toMatch(/held|audible/u);
    });
});
