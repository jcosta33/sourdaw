import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    stopAppTree,
    type KnownProcesses,
    type ProcessRow,
    type TreeDependencies,
    type TreeStop,
} from '../listening/runner/appProcessTree.ts';
import { installEmergencyHandlers } from '../listening/runner/deviceSession.ts';
import { assembleLiveRun, launchInOrder, type LaunchHooks } from '../listening/runner/liveRunAssembly.ts';
import { createLiveWiring, type LiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { recoverPendingRestore } from '../listening/runner/pendingRecovery.ts';
import { readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';
import { createTripHandler } from '../listening/runner/watchdogTrip.ts';

import type { OutputWatch } from '../listening/runner/outputGuard.ts';

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const WATCH: OutputWatch = { assertHeld: () => undefined, stop: () => undefined };
const OK = { ok: true, readBack: 'Built-in Speakers', error: null };

function treeOf(root: number | null, confirmed: boolean): TreeStop {
    return { root, members: root === null ? [] : [root], survivors: confirmed ? [] : [4243], confirmed, error: null };
}

describe('the live run assembled from its wiring (#8651)', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-live-assembly-'));
    });

    afterEach(() => {
        rmSync(state.directory, { recursive: true, force: true });
    });

    const recordPath = (): string => join(state.directory, 'restore.json');

    /** The real wiring over doubles, with `settle` observed; nothing touches a real device or lock. */
    function build(options: {
        drive: (watch: OutputWatch, hooks: LaunchHooks, wiring: LiveWiring) => Promise<void>;
        stopTree?: (root: number, known: KnownProcesses) => TreeStop;
    }) {
        const record = createRunRecord({
            scenarioId: 'assembly',
            scenarioPath: 'assembly.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: recordPath(),
        });
        const calls: string[] = [];
        const settled: Array<TreeStop | null> = [];
        const stopped: number[] = [];
        const wiring = createLiveWiring(
            {
                record,
                runDir: state.directory,
                scenarioId: 'assembly',
                appMarker: '/lane/electron/out/main.js',
                lock: { path: 'lock', tookOverStale: null, release: () => undefined },
                restorePath: recordPath(),
            },
            {
                prepare: () => SNAPSHOT,
                install: () => () => undefined,
                switchOutput: (name) => name,
                restore: (snapshot) => {
                    calls.push(`restore ${snapshot.output}`);
                    return OK;
                },
                hold: () => {
                    calls.push('hold');
                    return { ok: true, readBack: 'BlackHole 2ch', error: null };
                },
                log: () => undefined,
            }
        );
        const observed: LiveWiring = {
            ...wiring,
            settle: (tree) => {
                settled.push(tree);
                wiring.settle(tree);
            },
        };
        const run = assembleLiveRun({
            wiring: observed,
            record,
            armWatch: () => WATCH,
            drive: (watch, hooks) => options.drive(watch, hooks, wiring),
            quit: () => Promise.resolve(),
            stopTree: (root, known) => {
                stopped.push(root);
                return options.stopTree?.(root, known) ?? treeOf(root, true);
            },
        });
        return { run, record, wiring, calls, settled, stopped };
    }

    it('hands the settle exactly the tree the stop returned', async () => {
        const { run, record, settled, calls } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
            stopTree: (root) => treeOf(root, false),
        });

        await run.drive(WATCH);
        const stopped = await run.stopApp();
        run.settle(stopped);

        expect(stopped).toMatchObject({ root: 4242, confirmed: false });
        expect(settled.at(-1)).toBe(stopped);
        expect(settled.at(-1)).toBe(record.appTree);
        expect(calls.at(-1)).toBe('hold');
    });

    it('marks the launch as started before the driver launches, so an unlearned pid is held', async () => {
        const seen: { before: boolean | null; after: boolean | null } = { before: null, after: null };
        const { run, wiring, settled, calls } = build({
            drive: (_watch, hooks, live) => {
                seen.before = live.emergency.launchStarted;
                hooks.beforeLaunch();
                seen.after = live.emergency.launchStarted;
                return Promise.reject(new Error('launch failed before the pid was learned'));
            },
        });

        await expect(run.drive(WATCH)).rejects.toThrow('launch failed');
        const tree = await run.stopApp();
        run.settle(tree);

        expect(seen).toEqual({ before: false, after: true });
        expect(wiring.emergency.launchStarted).toBe(true);
        expect(tree).toMatchObject({ root: null, confirmed: false });
        expect(settled).toEqual([tree]);
        expect(calls).toEqual(['hold']);
    });

    it('feeds the learned pid to the emergency state, the record and the tree stop', async () => {
        const { run, wiring, stopped, calls } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
        });
        wiring.arm();

        await run.drive(WATCH);
        const tree = await run.stopApp();
        run.settle(tree);

        expect(stopped).toEqual([4242]);
        expect(tree).toMatchObject({ root: 4242, confirmed: true });
        expect(calls).toEqual(['restore Built-in Speakers']);
        expect(readPendingRestore(recordPath())).toEqual({ kind: 'none' });
    });

    it('records the learned pid in the pending-restore record while the run is live', async () => {
        const { run, wiring } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
        });
        wiring.arm();

        await run.drive(WATCH);

        expect(wiring.emergency.appPid).toBe(4242);
        expect(readPendingRestore(recordPath())).toMatchObject({ kind: 'pending', pending: { appPid: 4242 } });
    });

    it('presets the output as held, and a throw while stopping the app leaves it held', async () => {
        const { record, run } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
            stopTree: () => {
                throw new Error('ps blew up');
            },
        });

        expect(record.outputHeld).toBe(true);
        await run.drive(WATCH);
        await expect(run.stopApp()).rejects.toThrow('ps blew up');

        expect(record.outputHeld).toBe(true);
    });

    it('lets a settle that read back clear the preset hold', async () => {
        const { record, run } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
        });
        expect(record.outputHeld).toBe(true);

        await run.drive(WATCH);
        run.settle(await run.stopApp());

        expect(record.outputHeld).toBe(false);
    });

    it('clears the pid and the started flag once the tree is confirmed gone', async () => {
        const { run, wiring } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
        });

        await run.drive(WATCH);
        await run.stopApp();

        expect(wiring.emergency).toMatchObject({ appPid: null, launchStarted: false });
    });

    it('keeps the pid and the started flag while the tree is not confirmed gone', async () => {
        const { run, wiring } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
            stopTree: (root) => treeOf(root, false),
        });

        await run.drive(WATCH);
        await run.stopApp();

        expect(wiring.emergency).toMatchObject({ appPid: 4242, launchStarted: true });
    });

    const STARTED = 'Tue Dec 22 10:00:00 2026';

    /**
     * The app's root (100) and a helper (200) that left its group and ignores SIGKILL, over a fake
     * process table. `orphan` is what the table shows once the root has exited.
     */
    function survivorHost() {
        // The stop trusts only a listing that shows this running process.
        const self: ProcessRow = { pid: process.pid, ppid: 1, pgid: process.pid, zombie: false };
        const host = {
            rows: [
                self,
                { pid: 100, ppid: 50, pgid: 100, zombie: false, start: STARTED },
                { pid: 200, ppid: 100, pgid: 200, zombie: false, start: STARTED },
            ] as ProcessRow[],
            signals: [] as string[],
            clock: 0,
        };
        const dependencies: TreeDependencies = {
            list: () => host.rows,
            signal: (pid, group) => {
                host.signals.push(`${group ? 'group' : 'pid'} ${String(pid)}`);
                for (const row of host.rows) {
                    if (row.pid !== 200 && (group ? row.pgid : row.pid) === pid) {
                        row.zombie = true;
                    }
                }
            },
            sleep: (ms) => {
                host.clock += ms;
            },
            now: () => host.clock,
        };
        const orphan: ProcessRow = { pid: 200, ppid: 1, pgid: 200, zombie: false, start: STARTED };
        const stopTree = (root: number, known: KnownProcesses): TreeStop => stopAppTree(root, dependencies, 100, known);
        return { host, self, orphan, dependencies, stopTree };
    }

    /** A launched run whose watchdog has tripped: the first stop of the run, which cannot kill pid 200. */
    async function tripped() {
        const fake = survivorHost();
        const built = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(100);
                return Promise.resolve();
            },
            stopTree: fake.stopTree,
        });
        await built.run.drive(WATCH);
        createTripHandler({
            record: built.record,
            snapshot: SNAPSHOT,
            state: built.wiring.emergency,
            saveSurvivors: built.wiring.saveSurvivors,
            stopTree: fake.stopTree,
            restore: (snapshot) => {
                built.calls.push(`restore ${snapshot.output}`);
                return OK;
            },
            hold: () => {
                built.calls.push('hold');
                return { ok: true, readBack: 'BlackHole 2ch', error: null };
            },
            readInput: () => 'BlackHole 2ch',
        })('Elsewhere');
        fake.host.signals.length = 0;
        return { ...built, ...fake };
    }

    it('keeps the output held while a process an earlier stop could not kill is alive (#8965)', async () => {
        const { run, host, self, orphan, calls } = await tripped();
        host.rows = [self, orphan];

        const tree = await run.stopApp();
        run.settle(tree);

        expect(tree).toMatchObject({ confirmed: false, survivors: [200] });
        expect(calls).toEqual(['hold', 'hold']);
    });

    it('restores once a process an earlier stop could not kill has exited (#8965)', async () => {
        const { run, host, self, calls } = await tripped();
        host.rows = [self];

        const tree = await run.stopApp();
        run.settle(tree);

        expect(tree).toMatchObject({ confirmed: true, survivors: [] });
        expect(calls).toEqual(['hold', 'restore Built-in Speakers']);
    });

    it('neither waits for nor signals a new process that reused the pid (#8965)', async () => {
        const { run, host, self, orphan, calls } = await tripped();
        host.rows = [self, { ...orphan, start: 'Tue Dec 22 10:05:00 2026' }];

        const tree = await run.stopApp();
        run.settle(tree);

        expect(tree).toMatchObject({ confirmed: true, survivors: [] });
        expect(host.signals).not.toContain('pid 200');
        expect(calls).toEqual(['hold', 'restore Built-in Speakers']);
    });

    it('still holds when the later listing gives no start time for the pid (#8965)', async () => {
        const { run, host, self, calls } = await tripped();
        host.rows = [self, { pid: 200, ppid: 1, pgid: 200, zombie: false }];

        const tree = await run.stopApp();
        run.settle(tree);

        expect(tree).toMatchObject({ confirmed: false, survivors: [200] });
        expect(calls).toEqual(['hold', 'hold']);
    });

    it('leaves an unrelated group leader that reused the root pid, and its group, alone (#8965)', async () => {
        const { run, host, self, calls } = await tripped();
        const start = 'Tue Dec 22 10:05:00 2026';
        host.rows = [
            self,
            { pid: 100, ppid: 1, pgid: 100, zombie: false, start },
            { pid: 101, ppid: 100, pgid: 100, zombie: false, start },
        ];

        const tree = await run.stopApp();
        run.settle(tree);

        expect(tree).toMatchObject({ confirmed: true, survivors: [] });
        expect(host.signals).toEqual([]);
        expect(calls).toEqual(['hold', 'restore Built-in Speakers']);
    });

    it('holds in the emergency cleanup that follows an unconfirmed trip (#8965)', async () => {
        const { wiring, host, self, orphan, dependencies, calls } = await tripped();
        host.rows = [self, orphan];
        const handlers = new Map<string, (signal: string) => void>();
        vi.spyOn(process, 'on').mockImplementation((event, listener) => {
            handlers.set(String(event), listener as (signal: string) => void);
            return process;
        });
        vi.spyOn(process, 'off').mockImplementation(() => process);
        const remove = installEmergencyHandlers(wiring.emergency, {
            stopTree: (root, timeoutMs, known) => stopAppTree(root, dependencies, timeoutMs, known),
            restore: (snapshot) => {
                calls.push(`restore ${snapshot.output}`);
                return OK;
            },
            hold: () => {
                calls.push('hold');
                return { ok: true, readBack: 'BlackHole 2ch', error: null };
            },
            exit: () => undefined,
            log: () => undefined,
        });

        handlers.get('SIGTERM')?.('SIGTERM');
        remove();
        vi.restoreAllMocks();

        expect(calls).toEqual(['hold', 'hold']);
    });

    /** The next run's recovery over the record, listing `rows`; nothing matches the app marker. */
    const recoveryOver = (calls: string[]) => (rows: ProcessRow[]) =>
        recoverPendingRestore(recordPath(), {
            isAlive: () => false,
            list: () => rows,
            findByMarker: () => [],
            readOutput: () => 'BlackHole 2ch',
            readInput: () => 'Built-in Microphone',
            restore: (snapshot) => {
                calls.push(`restore ${snapshot.output}`);
                return OK;
            },
            hold: () => {
                calls.push('hold');
                return { ok: true, readBack: 'BlackHole 2ch', error: null };
            },
        });

    /** A run that ended held because pid 200 outlived both stops; its pending-restore record stays. */
    async function endedHeld() {
        const fake = await tripped();
        fake.host.rows = [fake.self, fake.orphan];
        fake.run.settle(await fake.run.stopApp());
        fake.calls.length = 0;
        return { ...fake, recover: recoveryOver(fake.calls) };
    }

    it('has saved the survivor at the trip, so a runner killed before its end-of-run stop leaves it (#8965)', async () => {
        const { self, orphan, calls } = await tripped();
        calls.length = 0;

        expect(readPendingRestore(recordPath())).toMatchObject({
            kind: 'pending',
            pending: { survivors: [{ pid: 200, start: STARTED }] },
        });
        expect(() => recoveryOver(calls)([self, orphan])).toThrow(/still alive \(200\)/u);
        expect(calls).toEqual([]);
    });

    it('saves no survivors at a trip whose stop is confirmed (#8965)', async () => {
        const { run, record, wiring } = build({
            drive: (_watch, hooks) => {
                hooks.beforeLaunch();
                hooks.onAppPid(4242);
                return Promise.resolve();
            },
        });
        await run.drive(WATCH);

        createTripHandler({
            record,
            snapshot: SNAPSHOT,
            state: wiring.emergency,
            saveSurvivors: wiring.saveSurvivors,
            stopTree: (root) => treeOf(root, true),
            restore: () => OK,
            hold: () => ({ ok: true, readBack: 'BlackHole 2ch', error: null }),
            readInput: () => 'BlackHole 2ch',
        })('Elsewhere');

        expect(readPendingRestore(recordPath())).toMatchObject({ kind: 'pending' });
        expect(readPendingRestore(recordPath())).not.toHaveProperty('pending.survivors');
    });

    it('does not count a saved survivor that is now a zombie (#8965)', async () => {
        const { recover, self, orphan } = await endedHeld();

        expect(recover([self, { ...orphan, zombie: true }])).toMatchObject({ action: 'restored' });
    });

    it('refuses recovery while a process the dead run could not kill is alive (#8965)', async () => {
        const { recover, self, orphan, calls } = await endedHeld();

        expect(() => recover([self, orphan])).toThrow(/still alive \(200\)/u);
        expect(calls).toEqual([]);
        expect(readPendingRestore(recordPath()).kind).toBe('pending');
    });

    it('recovers once that process has exited (#8965)', async () => {
        const { recover, self, calls } = await endedHeld();

        expect(recover([self])).toMatchObject({ action: 'restored' });
        expect(calls).toEqual(['restore Built-in Speakers']);
    });

    it('recovers when another process has since reused the saved pid (#8965)', async () => {
        const { recover, self, orphan, calls } = await endedHeld();

        expect(recover([self, { ...orphan, start: 'Tue Dec 22 10:05:00 2026' }])).toMatchObject({ action: 'restored' });
        expect(calls).toEqual(['restore Built-in Speakers']);
    });
});

describe('the launch order (#8651)', () => {
    it('tells the wiring the launch started before the launcher runs, then passes the pid callback through', async () => {
        const events: string[] = [];
        const pids: number[] = [];
        const hooks: LaunchHooks = {
            beforeLaunch: () => {
                events.push('beforeLaunch');
            },
            onAppPid: (pid) => {
                events.push('onAppPid');
                pids.push(pid);
            },
        };

        const app = await launchInOrder(hooks, (onAppPid) => {
            events.push('launch');
            onAppPid(4242);
            return Promise.resolve({ page: 'window' });
        });

        expect(events).toEqual(['beforeLaunch', 'launch', 'onAppPid']);
        expect(pids).toEqual([4242]);
        expect(app).toEqual({ page: 'window' });
    });

    it('does not call the launcher when the wiring cannot be told, and lets a launcher failure through', async () => {
        const launched: string[] = [];
        const refusing: LaunchHooks = {
            beforeLaunch: () => {
                throw new Error('not recorded');
            },
            onAppPid: () => undefined,
        };

        expect(() =>
            launchInOrder(refusing, () => {
                launched.push('launch');
                return Promise.resolve(null);
            })
        ).toThrow('not recorded');
        expect(launched).toEqual([]);
        await expect(
            launchInOrder({ beforeLaunch: () => undefined, onAppPid: () => undefined }, () =>
                Promise.reject(new Error('spawn failed'))
            )
        ).rejects.toThrow('spawn failed');
    });
});
