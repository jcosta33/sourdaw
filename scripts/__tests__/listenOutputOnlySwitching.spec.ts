import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { emergencyDefaults, holdOnBlackHole, restoreOutput } from '../listening/runner/deviceSession.ts';
import { isProcessAlive } from '../listening/runner/lockFile.ts';
import { recoverPendingRestore } from '../listening/runner/pendingRecovery.ts';
import { writePendingRestore } from '../listening/runner/pendingRestore.ts';

// The host seams are the defining modules: `execFileSync` is SwitchAudioSource, `spawnSync` is
// ps and pgrep. Nothing real runs, and the Vitest host interlock stays in force for every other
// spec because only this file stubs `refuseUnderTest`, to let the doubled call through.
const hostDoubles = vi.hoisted(() => ({
    execFileSync: vi.fn<(command: string, args: string[]) => string>(),
    spawnSync: vi.fn<(command: string) => { status: number | null; stdout: string }>(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:child_process')>()),
    execFileSync: hostDoubles.execFileSync,
    spawnSync: hostDoubles.spawnSync,
}));
vi.mock('../listening/runner/hostInterlock.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/hostInterlock.ts')>()),
    refuseUnderTest: vi.fn(),
}));
vi.mock('../listening/runner/lockFile.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/lockFile.ts')>()),
    isProcessAlive: vi.fn(),
}));

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const PENDING = {
    runnerPid: 70_001,
    startedAt: '2026-01-01T00:00:00.000Z',
    scenario: 'output-only',
    runDir: '/runs/output-only',
    restoreTo: 'Built-in Speakers',
    inputAtStart: 'Built-in Microphone',
    appMarker: '/lane/electron/out/main.js',
    appPid: 70_002,
};

/** A SwitchAudioSource that remembers the output it was set to; the input never changes. */
function fakeSwitchAudioSource(initialOutput: string): void {
    const current = { output: initialOutput };
    hostDoubles.execFileSync.mockImplementation((_command, args) => {
        const kind = args[args.indexOf('-t') + 1];
        if (args[0] === '-s') {
            if (kind === 'output') {
                current.output = args[1] ?? '';
            }
            return '';
        }
        return kind === 'output' ? `${current.output}\n` : `${SNAPSHOT.input}\n`;
    });
}

function argvs(): string[][] {
    return hostDoubles.execFileSync.mock.calls.map((call) => call[1]);
}

/** Every switch, with its target kind; a read is not a switch. */
function switches(): string[][] {
    return argvs().filter((args) => args[0] === '-s');
}

describe('every switch of the default device targets the output only (#8651)', () => {
    beforeEach(() => {
        fakeSwitchAudioSource('BlackHole 2ch');
    });

    afterEach(() => {
        vi.resetAllMocks();
    });

    it('setDefaultOutput switches the output, then reads the output back', () => {
        const readBack = setDefaultOutput('Built-in Speakers');

        expect(readBack).toBe('Built-in Speakers');
        expect(argvs()).toEqual([
            ['-s', 'Built-in Speakers', '-t', 'output'],
            ['-c', '-t', 'output'],
        ]);
    });

    it('restoreOutput never passes -t input', () => {
        const restored = restoreOutput(SNAPSHOT, { log: () => undefined });

        expect(restored.ok).toBe(true);
        expect(switches()).toEqual([['-s', 'Built-in Speakers', '-t', 'output']]);
        expect(argvs().flat()).not.toContain('input');
    });

    it('holdOnBlackHole never passes -t input', () => {
        fakeSwitchAudioSource('Built-in Speakers');

        const held = holdOnBlackHole();

        expect(held.ok).toBe(true);
        expect(switches()).toEqual([['-s', 'BlackHole 2ch', '-t', 'output']]);
        expect(argvs().flat()).not.toContain('input');
    });

    it('the emergency default restore and hold never pass -t input', () => {
        const defaults = emergencyDefaults();

        const restored = defaults.restore(SNAPSHOT, () => undefined);
        const held = defaults.hold();

        expect([restored.ok, held.ok]).toEqual([true, true]);
        expect(switches()).toEqual([
            ['-s', 'Built-in Speakers', '-t', 'output'],
            ['-s', 'BlackHole 2ch', '-t', 'output'],
        ]);
    });

    describe("recovery's default restore", () => {
        const state = { directory: '' };

        beforeEach(() => {
            state.directory = mkdtempSync(join(tmpdir(), 'listen-output-only-'));
            vi.mocked(isProcessAlive).mockReturnValue(false);
            const self = `${String(process.pid)} 1 ${String(process.pid)} S\n`;
            hostDoubles.spawnSync.mockImplementation((command) =>
                command === 'ps' ? { status: 0, stdout: self } : { status: 1, stdout: '' }
            );
        });

        afterEach(() => {
            rmSync(state.directory, { recursive: true, force: true });
        });

        it('switches the output back and never switches the input', () => {
            const path = join(state.directory, 'restore.json');
            writePendingRestore(path, PENDING);

            const recovered = recoverPendingRestore(path);

            expect(recovered?.action).toBe('restored');
            expect(switches()).toEqual([['-s', 'Built-in Speakers', '-t', 'output']]);
        });
    });
});
