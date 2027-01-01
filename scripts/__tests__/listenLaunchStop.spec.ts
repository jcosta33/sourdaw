import { spawn } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    findSpawnedChild,
    findSpawnedChildAsync,
    stopLaunchedApp,
    watchForSpawn,
} from '../listening/runner/appProcessTree.ts';
import { settleOutput } from '../listening/runner/deviceSession.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';
import { finalExitCode } from '../listening/runner/runScenario.ts';

const SNAPSHOT = { output: 'Mac mini Speakers', input: 'BlackHole 2ch' };
const spawned: number[] = [];

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

afterEach(() => {
    for (const pid of spawned.splice(0)) {
        if (isAlive(pid)) {
            process.kill(pid, 'SIGKILL');
        }
    }
});

/** A child whose command line carries `marker`, as Electron's carries the lane's Electron entry. Plays nothing. */
function spawnMarked(marker: string): number {
    // The trailing `true` keeps sh from exec-ing sleep, which would drop the marker from the command line.
    const child = spawn('/bin/sh', ['-c', 'sleep 30; true', marker], { detached: true, stdio: 'ignore' });
    if (child.pid === undefined) {
        throw new Error('the marked child has no pid');
    }
    spawned.push(child.pid);
    return child.pid;
}

function settleWith(launchStarted: boolean, appPid: number | null) {
    const restored: string[] = [];
    const settled = settleOutput(
        SNAPSHOT,
        stopLaunchedApp({ appPid, launchStarted, known: new Map() }),
        (snapshot) => {
            restored.push(snapshot.output);
            return { ok: true, readBack: snapshot.output, error: null };
        },
        () => {
            restored.push('BlackHole 2ch');
            return { ok: true, readBack: 'BlackHole 2ch', error: null };
        }
    );
    return { restored, settled };
}

describe('a launch whose pid was never learned', () => {
    it('holds the output on BlackHole instead of restoring the snapshot, and exits 2', () => {
        const { restored, settled } = settleWith(true, null);
        const record = createRunRecord({
            scenarioId: 'launch-stop',
            scenarioPath: 'launch-stop.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath: 'restore',
        });
        record.appTree = stopLaunchedApp({ appPid: null, launchStarted: true, known: new Map() });
        record.outputHeld = settled.held;

        expect(restored).toEqual(['BlackHole 2ch']);
        expect(settled.held).toBe(true);
        expect(record.appTree).toMatchObject({ root: null, confirmed: false });
        expect(finalExitCode(record)).toBe(2);
    });

    it('restores the snapshot when no launch was ever started', () => {
        const { restored, settled } = settleWith(false, null);

        expect(restored).toEqual(['Mac mini Speakers']);
        expect(settled.held).toBe(false);
    });
});

describe('learning the pid before the launch resolves', () => {
    it('finds a direct child by a marker on its command line and ignores other markers', () => {
        const marker = `/tmp/listen-launch-${String(process.pid)}/electron/out/main.js`;
        const pid = spawnMarked(marker);

        expect(findSpawnedChild(marker)).toBe(pid);
        expect(findSpawnedChild(`${marker}.other`)).toBeNull();
    });

    it('reports a child spawned after the watch started', async () => {
        const marker = `/tmp/listen-watch-${String(process.pid)}/electron/out/main.js`;
        const found: number[] = [];
        const stop = watchForSpawn(marker, (pid) => found.push(pid), findSpawnedChildAsync, 20);
        const pid = spawnMarked(marker);

        await expect.poll(() => found, { timeout: 2000, interval: 20 }).toEqual([pid]);
        stop();
    });

    it('stops polling after the first find, so the pid is reported once', async () => {
        vi.useFakeTimers();
        try {
            // Not found on the first two polls, found on the third and every later one.
            const misses = 2;
            let calls = 0;
            const found: number[] = [];
            const stop = watchForSpawn(
                'main.js',
                (pid) => found.push(pid),
                () => {
                    calls++;
                    return Promise.resolve(calls <= misses ? null : 4242);
                },
                20
            );

            await vi.advanceTimersByTimeAsync(200);
            stop();

            expect(found).toEqual([4242]);
            expect(calls).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });

    // A blocking pgrep every 100 ms stalled the runner's event loop during Playwright's launch
    // handshake; the poll runs pgrep asynchronously and never overlaps it.
    it('polls without blocking: a slow find is awaited, not stacked, and one settling after stop is dropped', async () => {
        vi.useFakeTimers();
        try {
            const pending: ((pid: number | null) => void)[] = [];
            const found: number[] = [];
            const stop = watchForSpawn(
                'main.js',
                (pid) => found.push(pid),
                () =>
                    new Promise<number | null>((resolve) => {
                        pending.push(resolve);
                    }),
                20
            );

            await vi.advanceTimersByTimeAsync(200);
            expect(pending).toHaveLength(1);

            stop();
            pending[0]?.(4242);
            await vi.advanceTimersByTimeAsync(100);

            expect(found).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });
});
