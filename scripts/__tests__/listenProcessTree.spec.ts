import { spawn, type ChildProcess } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    listProcesses,
    stopAppTree,
    stopLaunchedApp,
    type ProcessRow,
    type TreeDependencies,
} from '../listening/runner/appProcessTree.ts';
import { settleOutput } from '../listening/runner/deviceSession.ts';
import { createRunRecord, type RunRecord } from '../listening/runner/runRecord.ts';
import { finalExitCode } from '../listening/runner/runScenario.ts';
import { renderSummary } from '../listening/runner/summary.ts';
import { createTripHandler } from '../listening/runner/watchdogTrip.ts';

const SNAPSHOT = { output: 'Mac mini Speakers', input: 'BlackHole 2ch' };

function newRecord(): RunRecord {
    return createRunRecord({
        scenarioId: 'process-tree',
        scenarioPath: 'process-tree.json',
        scenarioSha256: '0'.repeat(64),
        laneHead: 'head',
        buildInputs: [],
        lockPath: 'lock',
        restorePath: 'restore',
    });
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

const spawned: number[] = [];

/**
 * Stands in for Electron as Playwright launches it: a process-group leader (`detached`)
 * with a helper child in its group. The child prints its pid, then both sleep. Nothing
 * here touches an audio device.
 */
async function launchGroup(): Promise<{ root: ChildProcess; helperPid: number }> {
    const root = spawn('/bin/sh', ['-c', 'sleep 30 & echo $!; wait'], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    const helperPid = await new Promise<number>((resolve, reject) => {
        root.stdout.once('data', (chunk: Buffer) => resolve(Number.parseInt(chunk.toString('utf8').trim(), 10)));
        root.once('error', reject);
    });
    spawned.push(helperPid);
    if (root.pid !== undefined) {
        spawned.push(root.pid);
    }
    return { root, helperPid };
}

afterEach(() => {
    for (const pid of spawned.splice(0)) {
        if (isAlive(pid)) {
            process.kill(pid, 'SIGKILL');
        }
    }
});

type FakeHost = { rows: ProcessRow[]; signals: string[]; clock: number };

/** The running test process: `stopAppTree` trusts a listing only when it shows this process. */
const SELF_ROW: ProcessRow = { pid: process.pid, ppid: 1, pgid: process.pid, zombie: false };

/** A fake process table: SIGKILL turns a row into a zombie unless its pid is listed as immortal. */
function fakeDependencies(
    host: FakeHost,
    options: { immortal?: number[]; denied?: number[]; failList?: boolean } = {}
): TreeDependencies {
    return {
        list: () => {
            if (options.failList === true) {
                throw new Error('ps unavailable');
            }
            return host.rows;
        },
        signal: (pid, group) => {
            host.signals.push(group ? `group ${pid}` : `pid ${pid}`);
            const hit = host.rows.filter((row) => (group ? row.pgid === pid : row.pid === pid));
            if (hit.length === 0) {
                throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
            }
            for (const row of hit) {
                if ((options.denied ?? []).includes(row.pid)) {
                    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
                }
                if (!(options.immortal ?? []).includes(row.pid)) {
                    row.zombie = true;
                }
            }
        },
        sleep: (ms) => {
            host.clock += ms;
        },
        now: () => host.clock,
    };
}

describe('stopAppTree', () => {
    const appRows = (): ProcessRow[] => [
        { pid: 100, ppid: 50, pgid: 100, zombie: false },
        // A renderer and the audio service share the leader's group.
        { pid: 101, ppid: 100, pgid: 100, zombie: false },
        { pid: 102, ppid: 100, pgid: 100, zombie: false },
        // A native host that left the group is still a descendant.
        { pid: 103, ppid: 101, pgid: 103, zombie: false },
        { pid: 900, ppid: 1, pgid: 900, zombie: false },
        SELF_ROW,
    ];

    it('kills the group and every descendant and confirms them gone, treating zombies as exited', () => {
        const host: FakeHost = { rows: appRows(), signals: [], clock: 0 };

        const stop = stopAppTree(100, fakeDependencies(host));

        expect(stop).toMatchObject({ confirmed: true, survivors: [], error: null });
        expect([...stop.members].sort()).toEqual([100, 101, 102, 103]);
        expect(host.signals[0]).toBe('group 100');
        expect(host.signals).toContain('pid 103');
        expect(host.rows.find((row) => row.pid === 900)?.zombie).toBe(false);
    });

    it('finds orphaned helpers by group after the leader is gone', () => {
        const host: FakeHost = {
            rows: [{ pid: 101, ppid: 1, pgid: 100, zombie: false }, SELF_ROW],
            signals: [],
            clock: 0,
        };

        const stop = stopAppTree(100, fakeDependencies(host));

        expect(stop.confirmed).toBe(true);
        expect(stop.members).toContain(101);
    });

    it('reports survivors and no confirmation when a member outlives the bounded wait', () => {
        const host: FakeHost = { rows: appRows(), signals: [], clock: 0 };

        const stop = stopAppTree(100, fakeDependencies(host, { immortal: [102] }), 500);

        expect(stop).toMatchObject({ confirmed: false, survivors: [102] });
        expect(host.clock).toBeGreaterThanOrEqual(500);
    });

    it('keeps counting an app process that took the old root pid, once its parent is gone (#8965)', () => {
        const first = 'Tue Dec 22 10:00:00 2026';
        const later = 'Tue Dec 22 10:05:00 2026';
        // The root (10) has exited; the helper that left its group (13) forked a child given that pid.
        const host: FakeHost = {
            rows: [
                { pid: 13, ppid: 1, pgid: 13, zombie: false, start: first },
                { pid: 10, ppid: 13, pgid: 13, zombie: false, start: later },
                SELF_ROW,
            ],
            signals: [],
            clock: 0,
        };
        const dependencies = fakeDependencies(host, { immortal: [10] });
        const known = new Map([
            [10, first],
            [13, first],
        ]);
        expect(stopAppTree(10, dependencies, 100, known)).toMatchObject({ confirmed: false, survivors: [10] });
        host.rows = [{ pid: 10, ppid: 1, pgid: 13, zombie: false, start: later }, SELF_ROW];

        const stop = stopAppTree(10, dependencies, 100, known);

        expect(stop).toMatchObject({ confirmed: false, survivors: [10] });
    });

    it('records a kill the host refused and leaves that member unconfirmed', () => {
        const host: FakeHost = {
            rows: [
                { pid: 100, ppid: 50, pgid: 100, zombie: false },
                { pid: 104, ppid: 100, pgid: 104, zombie: false },
                SELF_ROW,
            ],
            signals: [],
            clock: 0,
        };

        const stop = stopAppTree(100, fakeDependencies(host, { denied: [104] }), 200);

        expect(stop).toMatchObject({ confirmed: false, survivors: [104], error: expect.stringContaining('EPERM') });
    });

    it('cannot confirm anything when the process table cannot be read', () => {
        const host: FakeHost = { rows: appRows(), signals: [], clock: 0 };

        const stop = stopAppTree(100, fakeDependencies(host, { failList: true }));

        expect(stop).toMatchObject({ confirmed: false, error: expect.stringContaining('ps unavailable') });
    });

    it('does not confirm a tree from a listing that lacks this process', () => {
        // The app's rows are all gone from this listing, which would read as a clean stop, but it
        // also lacks the running test process: a truncated listing proves nothing.
        const host: FakeHost = { rows: [{ pid: 900, ppid: 1, pgid: 900, zombie: false }], signals: [], clock: 0 };

        const stop = stopAppTree(100, fakeDependencies(host));

        expect(stop).toMatchObject({
            root: 100,
            confirmed: false,
            error: expect.stringContaining('does not contain this process'),
        });
        expect(host.signals).toEqual([]);
    });
});

describe('the process listing', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('asks ps for the start time last and reads it whole, spaces included', () => {
        const asked: string[][] = [];

        const rows = listProcesses(1000, (_command, args) => {
            asked.push(args);
            return {
                status: 0,
                stdout: '    1     0     1 Ss   Tue Dec  8 09:01:02 2026    \n 4242  4100  4242 Z    Tue Dec 22 10:00:00 2026\n',
            };
        });

        expect(asked).toEqual([['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart=']]);
        expect(rows).toEqual([
            { pid: 1, ppid: 0, pgid: 1, zombie: false, start: 'Tue Dec 8 09:01:02 2026' },
            { pid: 4242, ppid: 4100, pgid: 4242, zombie: true, start: 'Tue Dec 22 10:00:00 2026' },
        ]);
    });

    it('runs ps in the C locale and UTC, keeping the rest of the environment', () => {
        vi.stubEnv('LC_ALL', 'pt_PT.UTF-8');
        vi.stubEnv('TZ', 'America/New_York');
        vi.stubEnv('LISTEN_SPEC_MARKER', 'kept');
        const environments: Array<NodeJS.ProcessEnv | undefined> = [];

        listProcesses(1000, (_command, _args, options) => {
            environments.push(options.env);
            return { status: 0, stdout: '' };
        });

        expect(environments).toEqual([expect.objectContaining({ LC_ALL: 'C', TZ: 'UTC', LISTEN_SPEC_MARKER: 'kept' })]);
    });

    // The real `ps`, listing only: a saved start time is compared by a later command in another shell.
    it('reads the same start time for a process whatever locale and time zone the caller has', () => {
        const ownStart = (locale: string, zone: string): string | undefined => {
            vi.stubEnv('LC_ALL', locale);
            vi.stubEnv('TZ', zone);
            return listProcesses().find((row) => row.pid === process.pid)?.start;
        };

        const first = ownStart('pt_PT.UTF-8', 'America/New_York');
        const second = ownStart('C', 'Asia/Tokyo');

        expect(first).toEqual(expect.any(String));
        expect(second).toBe(first);
    });
});

describe('end-of-run output settle', () => {
    const ok = (output: string) => ({ ok: true, readBack: output, error: null });

    it('restores the snapshot when no app was launched or its tree is confirmed gone', () => {
        const restored: string[] = [];
        const restore = (snapshot: { output: string }) => {
            restored.push(snapshot.output);
            return ok(snapshot.output);
        };
        const hold = () => ok('BlackHole 2ch');

        expect(settleOutput(SNAPSHOT, null, restore, hold).held).toBe(false);
        expect(
            settleOutput(
                SNAPSHOT,
                { root: 1, members: [1], survivors: [], confirmed: true, error: null },
                restore,
                hold
            ).held
        ).toBe(false);
        expect(restored).toEqual(['Mac mini Speakers', 'Mac mini Speakers']);
    });

    it('holds on BlackHole and makes the run a harness failure when the tree is not confirmed gone', () => {
        const restored: string[] = [];
        const tree = { root: 1, members: [1, 2], survivors: [2], confirmed: false, error: null };
        const settled = settleOutput(
            SNAPSHOT,
            tree,
            (snapshot) => {
                restored.push(snapshot.output);
                return ok(snapshot.output);
            },
            () => ok('BlackHole 2ch')
        );
        const record = newRecord();
        record.appTree = tree;
        record.deviceRestore = settled.restore;
        record.outputHeld = settled.held;

        expect(restored).toEqual([]);
        expect(settled).toMatchObject({ held: true, restore: { readBack: 'BlackHole 2ch' } });
        expect(finalExitCode(record)).toBe(2);
        expect(renderSummary(record)).toContain('HELD on BlackHole');
    });
});

describe('stopping the launched app before the output is restored', () => {
    it('restores the snapshot output only after every process in the app group has exited', async () => {
        const { root, helperPid } = await launchGroup();
        const aliveAtRestore: boolean[] = [];
        const record = newRecord();
        const state = { appPid: root.pid ?? null, launchStarted: true, known: new Map<number, string | undefined>() };
        const trip = createTripHandler({
            record,
            snapshot: SNAPSHOT,
            state,
            saveSurvivors: () => undefined,
            restore: (snapshot) => {
                aliveAtRestore.push(isAlive(helperPid));
                return { ok: true, readBack: snapshot.output, error: null };
            },
            // A double, so an unconfirmed stop on a loaded host never switches the real output.
            hold: () => ({ ok: true, readBack: 'BlackHole 2ch', error: null }),
            readInput: () => 'BlackHole 2ch',
        });

        trip('Mac mini Speakers');

        expect(aliveAtRestore).toEqual([false]);
        expect(isAlive(helperPid)).toBe(false);
        // The default stop wrote what it saw into the run's state, with the real listing's start time.
        expect(state.known.get(helperPid)).toEqual(expect.any(String));
    });

    // The end-of-run stop passes no stop of its own, so the default must hand the run's list on.
    it('stops a process the run already saw through the default stop, though nothing links it to the app', async () => {
        const survivor = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
        const survivorPid = survivor.pid;
        if (survivorPid === undefined) {
            throw new Error('the survivor has no pid');
        }
        spawned.push(survivorPid);
        const survivorExited = new Promise((resolve) => survivor.once('exit', resolve));
        const app = spawn('/usr/bin/true', { stdio: 'ignore' });
        const appExited = new Promise((resolve) => app.once('exit', resolve));
        const appPid = app.pid;
        if (appPid === undefined) {
            throw new Error('the app stand-in has no pid');
        }
        await appExited;
        const start = listProcesses().find((row) => row.pid === survivorPid)?.start;

        const stop = stopLaunchedApp({ appPid, launchStarted: true, known: new Map([[survivorPid, start]]) });

        expect(stop).toMatchObject({ confirmed: true });
        expect(stop?.members).toContain(survivorPid);
        await survivorExited;
        expect(isAlive(survivorPid)).toBe(false);
    });

    it('keeps the output on BlackHole and fails the run when a member cannot be confirmed dead', () => {
        const record = newRecord();
        const restored: string[] = [];
        const trip = createTripHandler({
            record,
            snapshot: SNAPSHOT,
            state: { appPid: 4242, launchStarted: true, known: new Map() },
            saveSurvivors: () => undefined,
            stopTree: (root) => ({ root, members: [root, 4243], survivors: [4243], confirmed: false, error: null }),
            restore: (snapshot) => {
                restored.push(snapshot.output);
                return { ok: true, readBack: snapshot.output, error: null };
            },
            hold: () => {
                restored.push('BlackHole 2ch');
                return { ok: true, readBack: 'BlackHole 2ch', error: null };
            },
            readInput: () => 'BlackHole 2ch',
        });

        trip('Mac mini Speakers');

        expect(restored).toEqual(['BlackHole 2ch']);
        expect(record.watchdog).toMatchObject({ outputHeld: true, tree: { survivors: [4243] } });
        expect(record.watchdog?.message).toContain('4243');
        expect(finalExitCode(record)).toBe(2);
    });
});
