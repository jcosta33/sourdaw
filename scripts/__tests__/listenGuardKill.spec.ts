import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { type Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recoverPendingRestore } from '../listening/runner/pendingRecovery.ts';
import { readPendingRestore } from '../listening/runner/pendingRestore.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'listeningEmergencyRunner.ts');
const REPOSITORY_ROOT = join(import.meta.dirname, '..', '..');

type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Runner = {
    child: ChildProcess;
    pid: number;
    exited: Promise<Exit>;
    /** Settles when the emergency handler has logged that it started (a synchronous stderr write). */
    cleanupStarted: Promise<void>;
    stderr: () => string;
};

function startRunner(directory: string, mode: 'slow' | 'fast' | 'unconfirmed'): Promise<Runner> {
    const child = spawn(
        process.execPath,
        ['--no-warnings', '--import', import.meta.resolve('tsx'), FIXTURE, directory, mode],
        { cwd: REPOSITORY_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return whenReady(child);
}

function declaredListenRun(): string {
    const manifest: unknown = JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'package.json'), 'utf8'));
    if (!declaresListenRun(manifest)) {
        throw new Error('package.json declares no listen:run command');
    }
    return manifest.scripts['listen:run'];
}

/** The `listen:run` command of package.json, split, with the runner script replaced by the fixture. */
function listenRunOverFixture(): { command: string; args: string[] } {
    const words = declaredListenRun().split(' ');
    expect(words.at(-1)).toBe('scripts/listenRun.ts');
    const [command = '', ...args] = words.slice(0, -1);
    return { command, args: [...args, FIXTURE] };
}

function declaresListenRun(manifest: unknown): manifest is { scripts: { 'listen:run': string } } {
    return (
        typeof manifest === 'object' &&
        manifest !== null &&
        'scripts' in manifest &&
        typeof manifest.scripts === 'object' &&
        manifest.scripts !== null &&
        'listen:run' in manifest.scripts &&
        typeof manifest.scripts['listen:run'] === 'string'
    );
}

/**
 * Starts the fixture with the command package.json declares for `listen:run`, without pnpm around
 * it, as the leader of its own process group.
 */
function startDeclaredRunner(directory: string, onSpawned: (leader: number) => void): Promise<Runner> {
    const { command, args } = listenRunOverFixture();
    const path = [join(REPOSITORY_ROOT, 'node_modules', '.bin'), process.env.PATH].join(delimiter);
    const child = spawn(command, [...args, directory, 'slow'], {
        cwd: REPOSITORY_ROOT,
        env: { ...process.env, PATH: path },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
    });
    if (child.pid !== undefined) {
        onSpawned(child.pid);
    }
    return whenReady(child);
}

/** Kills what is left of a detached runner's group, which can outlive its launcher. */
function killGroup(leader: number): void {
    try {
        process.kill(-leader, 'SIGKILL');
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
            throw error;
        }
    }
}

function whenReady(child: ChildProcessByStdio<null, Readable, Readable>): Promise<Runner> {
    const errors: string[] = [];
    child.stderr.setEncoding('utf8');
    const cleanupStarted = new Promise<void>((resolve) => {
        child.stderr.on('data', (chunk: string) => {
            errors.push(chunk);
            if (errors.join('').includes('Emergency cleanup (')) {
                resolve();
            }
        });
    });
    const exited = new Promise<Exit>((resolve) => {
        child.once('exit', (code, signal) => {
            resolve({ code, signal });
        });
    });
    const pid = child.pid;
    if (pid === undefined) {
        throw new Error('the fixture runner did not start');
    }
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return lines.next().then((first) => {
        if (first.done === true || first.value !== 'ready') {
            throw new Error(`the fixture runner did not become ready: ${errors.join('')}`);
        }
        return { child, pid, exited, cleanupStarted, stderr: () => errors.join('') };
    });
}

describe('a live run killed the way the resource guard kills it (#8651)', () => {
    const state: { directory: string; running: ChildProcess | null; group: number | null } = {
        directory: '',
        running: null,
        group: null,
    };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-guard-kill-'));
    });

    afterEach(() => {
        state.running?.kill('SIGKILL');
        if (state.group !== null) {
            killGroup(state.group);
            state.group = null;
        }
        rmSync(state.directory, { recursive: true, force: true });
    });

    const outputFile = (): string => join(state.directory, 'output.txt');
    const recordFile = (): string => join(state.directory, 'restore.json');
    const readOutput = (): string => readFileSync(outputFile(), 'utf8');

    it('leaves the output held on BlackHole with a record, and the next run restores it', async () => {
        const runner = await startRunner(state.directory, 'slow');
        state.running = runner.child;
        expect(readOutput()).toBe('BlackHole 2ch');

        // The guard's order: SIGTERM, then SIGKILL while the cleanup is still blocked in the tree stop.
        runner.child.kill('SIGTERM');
        await runner.cleanupStarted;
        runner.child.kill('SIGKILL');
        const exit = await runner.exited;

        expect(exit.signal).toBe('SIGKILL');
        // Cleanup never finished: the output is still held and the record is the only report.
        expect(readOutput()).toBe('BlackHole 2ch');
        const left = readPendingRestore(recordFile());
        expect(left).toMatchObject({
            kind: 'pending',
            pending: { runnerPid: runner.pid, restoreTo: 'Built-in Speakers' },
        });
        expect(existsSync(join(state.directory, 'run.json'))).toBe(false);

        const restores: string[] = [];
        const recovered = recoverPendingRestore(recordFile(), {
            list: () => [{ pid: process.pid, ppid: 1, pgid: process.pid, zombie: false }],
            findByMarker: () => [],
            readOutput,
            readInput: () => 'Built-in Microphone',
            restore: (snapshot) => {
                restores.push(snapshot.output);
                writeFileSync(outputFile(), snapshot.output);
                return { ok: readOutput() === snapshot.output, readBack: readOutput(), error: null };
            },
            // A double, so a refusal (a reused runner pid) never reaches the real device switch.
            hold: () => ({ ok: true, readBack: 'BlackHole 2ch', error: null }),
        });

        expect(recovered).toMatchObject({ action: 'restored', restoreTo: 'Built-in Speakers' });
        expect(restores).toEqual(['Built-in Speakers']);
        expect(readOutput()).toBe('Built-in Speakers');
        expect(readPendingRestore(recordFile())).toEqual({ kind: 'none' });
    });

    it('restores, clears the record and writes run.json when the emergency cleanup fits the grace', async () => {
        const runner = await startRunner(state.directory, 'fast');
        state.running = runner.child;

        runner.child.kill('SIGTERM');
        const exit = await runner.exited;

        expect(exit).toEqual({ code: 2, signal: null });
        expect(runner.stderr()).toContain('Emergency cleanup (SIGTERM).');
        expect(readOutput()).toBe('Built-in Speakers');
        expect(readPendingRestore(recordFile())).toEqual({ kind: 'none' });
        const written: unknown = JSON.parse(readFileSync(join(state.directory, 'run.json'), 'utf8'));
        expect(written).toMatchObject({
            exitCode: 2,
            outputHeld: false,
            deviceRestore: { ok: true, readBack: 'Built-in Speakers' },
            appTree: { confirmed: true },
        });
    });

    it('finishes the emergency cleanup under the command listen:run declares when a second SIGTERM arrives', async () => {
        const runner = await startDeclaredRunner(state.directory, (leader) => {
            state.group = leader;
        });

        // The guard signals the process group and every tracked pid, so the launcher hears it twice.
        process.kill(-runner.pid, 'SIGTERM');
        await runner.cleanupStarted;
        runner.child.kill('SIGTERM');
        const exit = await runner.exited;

        expect(readOutput()).toBe('Built-in Speakers');
        expect(readPendingRestore(recordFile())).toEqual({ kind: 'none' });
        const written: unknown = JSON.parse(readFileSync(join(state.directory, 'run.json'), 'utf8'));
        expect(written).toMatchObject({ exitCode: 2, outputHeld: false });
        expect(exit).toEqual({ code: 2, signal: null });
    });

    it('keeps the output on BlackHole and the record when the app tree is not confirmed gone', async () => {
        const runner = await startRunner(state.directory, 'unconfirmed');
        state.running = runner.child;

        runner.child.kill('SIGTERM');
        const exit = await runner.exited;

        expect(exit).toEqual({ code: 2, signal: null });
        expect(readOutput()).toBe('BlackHole 2ch');
        expect(readPendingRestore(recordFile())).toMatchObject({
            kind: 'pending',
            pending: { runnerPid: runner.pid, restoreTo: 'Built-in Speakers' },
        });
        const written: unknown = JSON.parse(readFileSync(join(state.directory, 'run.json'), 'utf8'));
        expect(written).toMatchObject({ exitCode: 2, outputHeld: true, appTree: { confirmed: false } });
    });
});

/** A guard line that puts pnpm back between the guard and the runner. */
const GUARDED_PNPM_RUN = /(?:pnpm guard|resourceGuard\.ts)\b.*\s--\s+pnpm\s+(?:run\s+)?listen:run\b/u;
const LISTENING_SKILL = join(REPOSITORY_ROOT, '.agents', 'skills', 'listening-tests', 'SKILL.md');

function linesOf(path: string): string[] {
    return readFileSync(path, 'utf8').split('\n');
}

/** Every file that may tell a reader how to run the listening runner under the guard. */
function guardedRunSources(): string[] {
    const scripts = join(REPOSITORY_ROOT, 'scripts');
    const entryPoints = readdirSync(scripts)
        .filter((name) => name.startsWith('listen') && name.endsWith('.ts'))
        .map((name) => join(scripts, name));
    const runner = readdirSync(join(scripts, 'listening'), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name));
    return [LISTENING_SKILL, join(REPOSITORY_ROOT, 'docs', '06-testing.md'), ...entryPoints, ...runner];
}

describe('the documented guarded listening run (#8651)', () => {
    it('guards the command listen:run declares, with no pnpm between the guard and the runner', () => {
        const guarded = linesOf(LISTENING_SKILL).filter(
            (line) => line.startsWith('pnpm guard') && /listen:run\b|scripts\/listenRun\.ts/u.test(line)
        );
        expect(guarded).toHaveLength(1);
        const expected = `${declaredListenRun()} `;
        expect(guarded[0]?.split(' -- ')[1]?.slice(0, expected.length)).toBe(expected);

        const throughPnpm = guardedRunSources().flatMap((path) =>
            linesOf(path)
                .filter((line) => GUARDED_PNPM_RUN.test(line))
                .map((line) => `${relative(REPOSITORY_ROOT, path)}: ${line}`)
        );
        expect(throughPnpm).toEqual([]);
    });
});
