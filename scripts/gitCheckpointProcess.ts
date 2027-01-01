import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

import { checkpointSocketRows } from './gitCheckpointSocket.ts';

const unavailable = 'unavailable';
export const diagnosticEnv = {
    ...process.env,
    GIT_TRACE2: '0',
    GIT_TRACE2_EVENT: '0',
    GIT_TRACE2_PERF: '0',
    GIT_OPTIONAL_LOCKS: '0',
};
export const windowsCheckpointProbeLimit = 7;
export const windowsCheckpointMetadataArgs = [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-common-dir',
    '--git-path',
    'objects',
    '--git-path',
    'index',
];
export const windowsCheckpointStagedArgs = [
    'diff',
    '--cached',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--ignore-submodules=dirty',
    '--no-relative',
    '--name-only',
    '-z',
    '--diff-filter=ACMR',
];
let windowsProbeCount = 0;

function sameArguments(actual: string[], expected: string[]) {
    return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function permittedWindowsProbe(args: string[]) {
    if (
        sameArguments(args, windowsCheckpointMetadataArgs) ||
        sameArguments(args, windowsCheckpointStagedArgs) ||
        sameArguments(args, ['rev-parse', '--verify', 'HEAD']) ||
        sameArguments(args, ['--version']) ||
        sameArguments(args, ['config', '--show-origin', '--get-all', 'trace2.eventtarget'])
    ) {
        return true;
    }
    const separator = args.indexOf('--');
    if (separator < 0) {
        return false;
    }
    const options = args.slice(0, separator);
    return [
        ['ls-files', '-z', '--cached'],
        ['ls-files', '-z', '--cached', '--exclude-standard'],
        ['ls-files', '-z', '--cached', '--others'],
        ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        ['ls-files', '-z', '--others', '--full-name'],
        ['ls-files', '-z', '--others', '--full-name', '--exclude-standard'],
    ].some((allowed) => sameArguments(options, allowed));
}

export function checkpointProbeCount() {
    return windowsProbeCount;
}

export function command(
    executable: string,
    args: string[],
    env = diagnosticEnv,
    timeout = 750,
    raw = false
): string | null {
    if (process.platform === 'win32') {
        if (executable !== 'git') {
            return null;
        }
        if (!permittedWindowsProbe(args)) {
            throw new Error('Windows checkpoint probe is not permitted');
        }
        if (++windowsProbeCount > windowsCheckpointProbeLimit) {
            throw new Error('Windows checkpoint probe budget exceeded');
        }
        args = [
            '--no-pager',
            '-c',
            'core.fsmonitor=false',
            '-c',
            'submodule.recurse=false',
            '-c',
            'diff.submodule=short',
            ...args,
        ];
        env = { ...env, GIT_NO_LAZY_FETCH: '1' };
    }
    const result = spawnSync(executable, args, {
        encoding: 'utf8',
        env,
        timeout,
        maxBuffer: 256 * 1024,
        windowsHide: true,
    });
    if (process.platform === 'win32' && result.error) {
        throw new Error('Windows checkpoint probe failed: ' + result.error.message);
    }
    if (result.status !== 0) {
        return null;
    }
    return raw ? result.stdout : result.stdout.trim();
}
export function processIdentity(pid: number): string | null {
    if (process.platform === 'win32') {
        return null;
    }
    return command('ps', ['-p', String(pid), '-o', 'pid=,ppid=,pgid=,state=,lstart=,comm='])?.slice(0, 1024) ?? null;
}
function sameProcess(first: string | null, second: string | null): boolean {
    if (!first || !second) {
        return false;
    }
    const stable = (value: string) =>
        value
            .trim()
            .split(/\s+/)
            .filter((_, index) => index !== 3)
            .join(' ');
    return stable(first) === stable(second);
}
function sample(pid: number, identity: string | null): string | null {
    if (process.platform !== 'darwin' || !sameProcess(identity, processIdentity(pid))) {
        return null;
    }
    return command('/usr/bin/sample', [String(pid), '1'], diagnosticEnv, 2500);
}
function queueSnapshot(socket: string | undefined, pid: number) {
    const monotonicNs = process.hrtime.bigint().toString();
    if (!socket || process.platform !== 'darwin') {
        return { monotonicNs, rows: unavailable };
    }
    const result = spawnSync('/usr/sbin/netstat', ['-anv', '-f', 'unix'], {
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0) {
        return { monotonicNs, rows: unavailable };
    }
    const rows = checkpointSocketRows(result.stdout, socket, pid);
    if (rows?.some((row) => Buffer.byteLength(row) > 2048)) {
        return { monotonicNs, rows: unavailable, reason: 'queue row exceeds 2048 bytes' };
    }
    return { monotonicNs, rows: rows ?? unavailable };
}
function writeObservation(path: string | undefined, observation: Record<string, unknown>) {
    if (!path) {
        return;
    }
    try {
        writeFileSync(path, JSON.stringify(observation), { mode: 0o600 });
    } catch {
        // Partial evidence is optional and cannot control the Git writer.
    }
}
export function checkpointSamplePayload(stack: string | null) {
    const bytes = stack === null ? null : Buffer.from(stack);
    return {
        sample: bytes === null ? null : bytes.subarray(0, 65536).toString('base64'),
        sampleEncoding: 'base64',
        sampleOmittedBytes: bytes === null ? null : Math.max(0, bytes.length - 65536),
    };
}
export function runCheckpointSample(
    pid: number,
    initial: string | null,
    trace: string,
    partialPath: string | undefined
): Record<string, unknown> {
    const current = processIdentity(pid);
    const matchedSocket = trace.match(/af_unix:(?:stream:|dgram:)?(\/[^\s]+)/)?.[1];
    const socket = matchedSocket && matchedSocket.length <= 4096 ? matchedSocket : undefined;
    const first = queueSnapshot(socket, pid);
    const observation: Record<string, unknown> = {
        capturedAtNs: process.hrtime.bigint().toString(),
        identity: current,
        identityMatches: sameProcess(initial, current),
        socket,
        queueSnapshots: [first],
        sample: 'observation pending',
        socketHolderIdentities: unavailable,
    };
    writeObservation(partialPath, observation);
    const stack = sample(pid, initial);
    Object.assign(observation, checkpointSamplePayload(stack));
    writeObservation(partialPath, observation);
    const second = queueSnapshot(socket, pid);
    observation.queueSnapshots = [first, second];
    observation.queue = second.rows;
    writeObservation(partialPath, observation);
    let holders: string | null = null;
    if (socket) {
        holders = command('/usr/sbin/lsof', ['-t', '-n', '-a', '-U', socket], diagnosticEnv, 1000);
    }
    const holderPids =
        holders
            ?.split(/\s+/)
            .filter((value) => /^\d+$/.test(value))
            .slice(0, 8) ?? [];
    observation.socketHolderIdentities = holderPids.map(
        (value) => command('ps', ['-p', value, '-o', 'pid=,ppid=,pgid=,state=,lstart='])?.slice(0, 1024) ?? null
    );
    writeObservation(partialPath, observation);
    return observation;
}
