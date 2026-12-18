import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assembleLiveRun, launchInOrder, type LaunchHooks } from '../listening/runner/liveRunAssembly.ts';
import { createLiveWiring, type LiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';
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
        stopTree?: (root: number) => TreeStop;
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
            stopTree: (root) => {
                stopped.push(root);
                return options.stopTree?.(root) ?? treeOf(root, true);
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
