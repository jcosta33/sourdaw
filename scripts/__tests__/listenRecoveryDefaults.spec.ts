import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readDefaultDevice, setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { isProcessAlive } from '../listening/runner/lockFile.ts';
import { findByMarker, recoverPendingRestore } from '../listening/runner/pendingRecovery.ts';
import { readPendingRestore, writePendingRestore } from '../listening/runner/pendingRestore.ts';

// The defining modules of the real host seams are mocked, so the defaults run for real and
// reach a double instead of the host (testing-file-layout: a module outside the inject map).
const spawnDouble = vi.hoisted(() =>
    vi.fn<
        (command: string, args: string[], options: object) => { error?: Error; status: number | null; stdout: string }
    >()
);
vi.mock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawnSync: spawnDouble,
}));
vi.mock('../listening/runner/audioDevices.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/audioDevices.ts')>()),
    readDefaultDevice: vi.fn(),
    setDefaultOutput: vi.fn(),
}));
vi.mock('../listening/runner/lockFile.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/lockFile.ts')>()),
    isProcessAlive: vi.fn(),
}));

const PENDING = {
    runnerPid: 70_001,
    startedAt: '2026-01-01T00:00:00.000Z',
    scenario: 'defaults',
    runDir: '/runs/defaults',
    restoreTo: 'Built-in Speakers',
    inputAtStart: 'Built-in Microphone',
    appMarker: '/lane/electron/out/main.js',
    appPid: 70_002,
};

/** What `ps` prints for this running process; recovery refuses a listing without it. */
const SELF_LISTING = `${String(process.pid)} 1 ${String(process.pid)} S\n`;

type Spawned = { error?: Error; status: number | null; stdout: string };

/** The `ps` listing and the `pgrep` search answer from one table; the real child process never starts. */
function answerSpawns(ps: Spawned, pgrep: Spawned): void {
    const answers: Record<string, Spawned> = { ps, pgrep };
    spawnDouble.mockImplementation((command) => answers[command] ?? { status: 127, stdout: '' });
}

describe('findByMarker', () => {
    const run = (result: Spawned): number[] => findByMarker('/lane/electron/out/main.js', () => result);

    it('returns the pids pgrep lists on exit 0', () => {
        expect(run({ status: 0, stdout: '70002\n70003\n' })).toEqual([70_002, 70_003]);
    });

    it('treats exit 1 as no match', () => {
        expect(run({ status: 1, stdout: '' })).toEqual([]);
    });

    it('throws on any other exit, so the tree is not confirmed gone', () => {
        expect(() => run({ status: 2, stdout: '' })).toThrow(/pgrep exited 2/u);
    });

    it('throws when a signal ended pgrep (a null status)', () => {
        expect(() => run({ status: null, stdout: '' })).toThrow(/pgrep exited null/u);
    });

    it('throws a spawn error', () => {
        expect(() => run({ error: new Error('spawn pgrep ENOENT'), status: null, stdout: '' })).toThrow(/ENOENT/u);
    });

    it('searches for the escaped marker with a timeout', () => {
        const calls: Array<[string, string[], number]> = [];

        findByMarker('/lane/electron/out/main.js', (command, args, options) => {
            calls.push([command, args, options.timeout]);
            return { status: 1, stdout: '' };
        });

        expect(calls).toEqual([['pgrep', ['-f', '/lane/electron/out/main\\.js'], 2000]]);
    });
});

describe('the recovery defaults reach the real seams', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-recovery-defaults-'));
        vi.mocked(isProcessAlive).mockReturnValue(false);
        answerSpawns({ status: 0, stdout: SELF_LISTING }, { status: 1, stdout: '' });
        vi.mocked(readDefaultDevice).mockImplementation((kind) =>
            kind === 'output' ? 'BlackHole 2ch' : 'Built-in Microphone'
        );
        vi.mocked(setDefaultOutput).mockImplementation((name) => name);
    });

    afterEach(() => {
        vi.resetAllMocks();
        rmSync(state.directory, { recursive: true, force: true });
    });

    it('probes the runner, lists processes, searches the marker, reads both devices and restores', () => {
        const path = join(state.directory, 'restore.json');
        writePendingRestore(path, PENDING);

        const recovered = recoverPendingRestore(path);

        expect(recovered).toMatchObject({ action: 'restored', currentInput: 'Built-in Microphone' });
        expect(isProcessAlive).toHaveBeenCalledWith(PENDING.runnerPid);
        const commands = spawnDouble.mock.calls.map((call) => call[0]);
        expect(commands).toEqual(['ps', 'pgrep']);
        expect(spawnDouble.mock.calls[1]?.[1]).toEqual(['-f', '/lane/electron/out/main\\.js']);
        expect(vi.mocked(readDefaultDevice).mock.calls.map((call) => call[0])).toEqual(['output', 'input']);
        expect(vi.mocked(setDefaultOutput).mock.calls[0]?.[0]).toBe('Built-in Speakers');
        expect(readPendingRestore(path)).toEqual({ kind: 'none' });
    });

    it('refuses through the real marker search when it finds a survivor', () => {
        const path = join(state.directory, 'restore.json');
        writePendingRestore(path, PENDING);
        answerSpawns({ status: 0, stdout: SELF_LISTING }, { status: 0, stdout: '70099\n' });

        expect(() => recoverPendingRestore(path)).toThrow(/70099/u);
        expect(setDefaultOutput).not.toHaveBeenCalled();
    });

    it('holds a real-device output on BlackHole through the real setter when the old app is alive', () => {
        const path = join(state.directory, 'restore.json');
        writePendingRestore(path, PENDING);
        answerSpawns({ status: 0, stdout: SELF_LISTING }, { status: 0, stdout: '70099\n' });
        vi.mocked(readDefaultDevice).mockImplementation((kind) =>
            kind === 'output' ? 'AirPods' : 'Built-in Microphone'
        );

        expect(() => recoverPendingRestore(path)).toThrow(/switching it to BlackHole 2ch was attempted/u);
        expect(vi.mocked(setDefaultOutput).mock.calls.map((call) => call[0])).toEqual(['BlackHole 2ch']);
    });
});
