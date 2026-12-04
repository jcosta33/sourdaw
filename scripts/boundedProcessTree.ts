import {
    spawn,
    spawnSync,
    type SpawnSyncOptions,
    type SpawnSyncOptionsWithStringEncoding,
    type SpawnSyncReturns,
} from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, exit, kill as killProcess } from 'node:process';

/**
 * Hard bounds for child processes started by the health-gate checks.
 *
 * Why a plain `spawnSync` timeout is not a bound. It SIGKILLs only the direct
 * child, and `spawnSync` returns only after the child's output pipes close. A
 * grandchild (`jq`, `git`, `sleep`) that inherited a pipe keeps it open, so the
 * call blocks past the timeout. Vitest's case timeout cannot fire either, since
 * the blocked call holds the event loop.
 *
 * Why this works. The child gets its own session and process group
 * (`detached: true`, which libuv implements with `setsid`, on Linux and macOS).
 * Its stdout and stderr go to files and its stdin to a file or `/dev/null`, so
 * no pipe exists for a grandchild to hold and `spawnSync` waits on the child's
 * exit alone. Afterward the whole group is killed with SIGKILL through
 * `kill(-pid)`, which takes every descendant that stayed in the group, whether
 * the child timed out or exited and left a background process behind.
 */

export type BoundedSpawnResult = SpawnSyncReturns<string>;

export function spawnBoundedSync(
    command: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
    boundMs: number
): BoundedSpawnResult {
    const commandText = [command, ...args].join(' ');
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-bounded-spawn-'));
    const stdoutPath = join(directory, 'stdout');
    const stderrPath = join(directory, 'stderr');
    const stdinPath = join(directory, 'stdin');
    const descriptors: number[] = [];
    try {
        const open = (path: string, flags: string): number => {
            const descriptor = openSync(path, flags);
            descriptors.push(descriptor);
            return descriptor;
        };
        const { input, ...spawnOptions } = options;
        if (input !== undefined) {
            writeFileSync(stdinPath, input);
        }
        const stdin = input === undefined ? 'ignore' : open(stdinPath, 'r');
        // `detached` runs the child under setsid. Node implements it for spawnSync
        // but its type declarations omit it, so the options are built apart from
        // the call to skip the excess-property check.
        const groupLeaderOptions: SpawnSyncOptions & { detached: true } = {
            ...spawnOptions,
            detached: true,
            killSignal: 'SIGKILL',
            stdio: [stdin, open(stdoutPath, 'w'), open(stderrPath, 'w')],
            timeout: Math.min(options.timeout ?? boundMs, boundMs),
        };
        const result = spawnSync(command, args, groupLeaderOptions);
        if (result.pid > 0) {
            killGroup(result.pid);
        }
        if (result.error) {
            throw new Error(
                `\`${commandText}\` did not complete within ${String(boundMs)} ms: ${result.error.message}`
            );
        }
        const stdout = readFileSync(stdoutPath, 'utf8');
        const stderr = readFileSync(stderrPath, 'utf8');
        return {
            pid: result.pid,
            status: result.status,
            signal: result.signal,
            output: [null, stdout, stderr],
            stdout,
            stderr,
        };
    } finally {
        for (const descriptor of descriptors) {
            closeSync(descriptor);
        }
        rmSync(directory, { recursive: true, force: true });
    }
}

function killGroup(pid: number): void {
    try {
        killProcess(-pid, 'SIGKILL');
    } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') {
            throw error;
        }
    }
}

/**
 * Command-line form for a whole script: `node scripts/boundedProcessTree.ts
 * <bound-ms> -- <command> [args...]`. Output streams straight through, and the
 * command's process group is killed at the bound, so a step that hangs fails
 * with the command text and the bound instead of running to the job limit.
 */
function runBounded(boundMs: number, command: string, args: readonly string[]): void {
    const commandText = [command, ...args].join(' ');
    const child = spawn(command, args, { detached: true, stdio: 'inherit' });
    const timer = setTimeout(() => {
        if (child.pid !== undefined) {
            killGroup(child.pid);
        }
        process.stderr.write(
            `\`${commandText}\` did not complete within ${String(boundMs)} ms; killed its process tree\n`
        );
        exit(124);
    }, boundMs);
    child.on('error', (error) => {
        clearTimeout(timer);
        process.stderr.write(`\`${commandText}\` failed to start: ${error.message}\n`);
        exit(127);
    });
    child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (child.pid !== undefined) {
            killGroup(child.pid);
        }
        exit(code ?? (signal === null ? 1 : 128));
    });
}

if (import.meta.main) {
    const separator = argv.indexOf('--');
    const boundMs = Number(argv[2]);
    const [command, ...args] = argv.slice(separator + 1);
    if (separator !== 3 || !Number.isInteger(boundMs) || boundMs <= 0 || command === undefined) {
        process.stderr.write('usage: node scripts/boundedProcessTree.ts <bound-ms> -- <command> [args...]\n');
        exit(2);
    }
    runBounded(boundMs, command, args);
}
