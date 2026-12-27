import {
    spawnSync,
    type SpawnSyncOptions,
    type SpawnSyncOptionsWithStringEncoding,
    type SpawnSyncReturns,
} from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kill as killProcess } from 'node:process';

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

/** The effects `killGroup` needs, apart so that a test can refuse a signal without sending one. */
export type GroupEffects = Readonly<{
    signal: (group: number) => void;
    listGroups: () => Readonly<{ status: number | null; stdout: string }>;
}>;

const SYSTEM_GROUP_EFFECTS: GroupEffects = {
    signal: (group) => killProcess(-group, 'SIGKILL'),
    listGroups: () =>
        spawnSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8', killSignal: 'SIGKILL', timeout: 5000 }),
};

export function killGroup(pid: number, effects: GroupEffects = SYSTEM_GROUP_EFFECTS): void {
    try {
        effects.signal(pid);
    } catch (error) {
        if (!(error instanceof Error) || !('code' in error)) {
            throw error;
        }
        // macOS answers EPERM, not ESRCH, while every member of the group has ended but is not yet reaped.
        if (error.code !== 'ESRCH' && (error.code !== 'EPERM' || !hasOnlyEndedMembers(pid, effects))) {
            throw error;
        }
    }
}

/** False when `ps` cannot say, so that a refusal is never hidden unexplained. */
function hasOnlyEndedMembers(group: number, effects: GroupEffects): boolean {
    const listing = effects.listGroups();
    return listing.status === 0 && /^\s*\d+\s+\S/m.test(listing.stdout) && !hasLiveMember(listing.stdout, group);
}

/** Reads `ps -o pgid=,stat=` rows; a state starting with Z has ended. */
export function hasLiveMember(rows: string, group: number): boolean {
    return rows.split('\n').some((row) => {
        const [rowGroup, state] = row.trim().split(/\s+/);
        return Number(rowGroup) === group && state !== undefined && !state.startsWith('Z');
    });
}
