import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';

import type { ProcessGroupSnapshot } from '../processSnapshot.ts';
import {
    compareStoredStart,
    legacyWindowsProcessStartedAt,
    parseCLocaleStartTime,
    parseWindowsProcessCensus,
    windowsProcessCensusArguments,
    windowsProcessStartedAtArguments,
} from '../resourceGuardProcessStart.ts';
import {
    processIsGone,
    type ProcessRow,
    type ProcessTreeHost,
} from '../resourceGuardProcessTree.ts';
import type {
    StorageProcessIdentity,
    StorageRecoveryPorts,
} from '../resourceGuardStorage.ts';
import { PROCESS_SESSION_ENV } from './contracts.ts';

export type ProcessMetadata = Extract<
    ProcessGroupSnapshot,
    { status: 'available' }
>['rows'][number];

// Pin ps lstart to C's fixed 24-character English layout in UTC so a persisted
// start names one instant, while preserving the inherited character-set locale.
// LC_ALL would override LC_TIME, so move its effective character-set value to
// LC_CTYPE before removing it.
export function psStartTimeEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const { LC_ALL: lcAll, ...env } = source;
    if (lcAll !== undefined && lcAll !== '') {
        env.LC_CTYPE = lcAll;
    }
    env.LC_TIME = 'C';
    env.TZ = 'UTC';
    return env;
}

export function processStartedAt(pid: number): string | undefined {
    if (platform() === 'win32') {
        const result = spawnSync('powershell.exe', windowsProcessStartedAtArguments(pid), { encoding: 'utf8' });
        return result.status === 0 ? result.stdout.trim() || undefined : undefined;
    }
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: psStartTimeEnvironment(),
    });
    if (result.status !== 0) {
        return undefined;
    }
    return parseCLocaleStartTime(result.stdout.trim());
}

export function processStartedAtInherited(pid: number): string | undefined {
    if (platform() === 'win32') {
        return legacyWindowsProcessStartedAt(pid);
    }
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
    if (result.status !== 0) {
        return undefined;
    }
    return result.stdout.trim() || undefined;
}

// psStartTimeEnvironment pins LC_TIME to C and TZ to UTC, so lstart is the
// fixed 24-character English timestamp of one unambiguous instant; keeping it
// in the same census row as the parent edge makes the process identity and its
// authority one coherent observation.
const psColumns = 'pid=,ppid=,pgid=,rss=,lstart=,command=';

export function psSamplingArgs(hostPlatform: NodeJS.Platform, sessionToken: string | undefined): string[] {
    if (sessionToken === undefined) {
        return ['-axo', psColumns];
    }
    if (hostPlatform === 'darwin') {
        return ['eww', '-axo', psColumns];
    }
    return ['eww', 'axo', psColumns];
}

export function parsePsProcessCensus(stdout: string, sessionToken?: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/.exec(line);
        if (match === null) {
            continue;
        }
        const startedAt = parseCLocaleStartTime(match[5]?.trim() ?? '');
        if (startedAt === undefined) {
            continue;
        }
        const command = match[6] ?? '';
        rows.push({
            pid: Number(match[1]),
            parentPid: Number(match[2]),
            processGroupId: Number(match[3]),
            rssBytes: Number(match[4]) * 1024,
            startedAt,
            sessionOwned: sessionToken !== undefined && command.includes(`${PROCESS_SESSION_ENV}=${sessionToken}`),
            command,
        });
    }
    return rows;
}

function processCensus(sessionToken?: string): { rows: ProcessRow[]; rawOutput?: string } | undefined {
    if (platform() === 'win32') {
        const result = spawnSync('powershell.exe', windowsProcessCensusArguments(), {
            encoding: 'utf8',
            maxBuffer: 8 * 1024 * 1024,
        });
        if (result.status !== 0 || result.stdout.trim() === '') {
            return undefined;
        }
        const rows = parseWindowsProcessCensus(result.stdout);
        if (rows === undefined || !usableProcessRows(rows)) {
            return undefined;
        }
        return { rows };
    }
    const samplingArgs = psSamplingArgs(platform(), sessionToken);
    const result = spawnSync('ps', samplingArgs, {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 16 * 1024 * 1024,
        env: psStartTimeEnvironment(),
    });
    if (result.status !== 0) {
        return undefined;
    }
    const rows = parsePsProcessCensus(result.stdout, sessionToken);
    if (!usableProcessRows(rows)) {
        return undefined;
    }
    return { rows, rawOutput: result.stdout };
}

function usableProcessRows(rows: ProcessRow[]): boolean {
    return (
        rows.some((row) => row.pid === process.pid) &&
        rows.every(
            (row) =>
                Number.isSafeInteger(row.pid) &&
                row.pid > 0 &&
                Number.isSafeInteger(row.parentPid) &&
                row.parentPid >= 0 &&
                Number.isSafeInteger(row.processGroupId) &&
                row.processGroupId >= 0 &&
                Number.isSafeInteger(row.rssBytes) &&
                row.rssBytes >= 0
        )
    );
}

function processTable(sessionToken?: string): ProcessRow[] | undefined {
    return processCensus(sessionToken)?.rows;
}

export const processTreeHost: ProcessTreeHost = {
    platform,
    processTable,
    processStartedAt,
    processStartedAtInherited,
    kill: (pid, signal) => process.kill(pid, signal),
    terminateWindowsTree: (pid) => {
        spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    },
};

function storageIdentityState(identity: StorageProcessIdentity): 'alive' | 'dead' | 'unknown' {
    if (processIsGone(identity.pid)) {
        return 'dead';
    }
    const startedAt = processStartedAt(identity.pid);
    const comparison = compareStoredStart(processTreeHost, identity.pid, identity.startedAt, startedAt);
    if (comparison === 'match') {
        return 'alive';
    }
    if (comparison === 'mismatch') {
        return 'dead';
    }
    return 'unknown';
}

export function defaultStoragePorts(override?: Partial<StorageRecoveryPorts>): StorageRecoveryPorts {
    const identityState = override?.identityState ?? storageIdentityState;
    const sessionState =
        override?.sessionState ??
        ((owner) => {
            if (owner.child !== undefined) {
                const state = identityState(owner.child);
                if (state !== 'dead') {
                    return state;
                }
            }
            for (const tracked of owner.tracked) {
                const state = identityState(tracked);
                if (state !== 'dead') {
                    return state;
                }
            }
            const rows = processTable(owner.token);
            if (rows === undefined) {
                return 'unknown';
            }
            return rows.some((row) => row.sessionOwned) ? 'alive' : 'dead';
        });
    const ports: StorageRecoveryPorts = {
        identityState,
        sessionState,
    };
    if (override?.localReleaseAllowed !== undefined) {
        ports.localReleaseAllowed = override.localReleaseAllowed;
    }
    return ports;
}
