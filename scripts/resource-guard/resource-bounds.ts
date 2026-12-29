import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { freemem, platform, totalmem } from 'node:os';

import {
    DISK_RESERVE_ENV,
    DEFAULT_DISK_RESERVE_BYTES,
} from '../resourceGuardStorage.ts';
import { RESOURCE_ROOT_ENV } from '../resourceGuardAdmissionRoot.ts';
import { cgroupAvailableMemoryBytes } from '../resourceGuardCgroup.ts';
import {
    PROCESS_SESSION_ENV,
    RESOURCE_SESSION_ENV,
    type ResourceSession,
} from './contracts.ts';

export const defaultOutputLimitBytes = 16 * 1024;
export const defaultMemoryReserveBytes = 2 * 1024 ** 3;
export const minimumCommandBudgetBytes = 512 * 1024 ** 2;
export const defaultSampleIntervalMs = 250;
export const hostPressureSampleIntervalMs = 2_000;

type LinuxMemoryReading =
    | { status: 'read'; bytes: number }
    | { status: 'unavailable' };

function readLinuxMemory(): LinuxMemoryReading {
    try {
        const memAvailableBytes = parseMemAvailableBytes(readFileSync('/proc/meminfo', 'utf8'));
        if (memAvailableBytes === undefined) {
            return { status: 'unavailable' };
        }
        const cgroupAvailableBytes = cgroupAvailableMemoryBytes();
        if (cgroupAvailableBytes === undefined) {
            return { status: 'read', bytes: memAvailableBytes };
        }
        return { status: 'read', bytes: Math.min(memAvailableBytes, cgroupAvailableBytes) };
    } catch {
        return { status: 'unavailable' };
    }
}

export function availableMemoryBytes(): number | undefined {
    if (platform() === 'darwin') {
        const result = spawnSync('/usr/bin/memory_pressure', ['-Q'], { encoding: 'utf8' });
        const match = /System-wide memory free percentage:\s*(\d+)%/.exec(`${result.stdout}\n${result.stderr}`);
        if (result.status === 0 && match?.[1] !== undefined) {
            return totalmem() * (Number(match[1]) / 100);
        }
        return undefined;
    }
    if (platform() === 'linux') {
        const reading = readLinuxMemory();
        if (reading.status === 'read') {
            return reading.bytes;
        }
    }
    return freemem();
}

export function parseMemAvailableBytes(meminfo: string): number | undefined {
    const match = /^MemAvailable:\s*(\d+)\s*kB$/m.exec(meminfo);
    return match?.[1] === undefined ? undefined : Number(match[1]) * 1024;
}

function boundedPositiveInteger(value: string | undefined, cap: number): string {
    const parsed = value === undefined ? Number.NaN : Number(value);
    return String(Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, cap) : cap);
}

function boundedNodeOptions(value: string | undefined, ceilingMib: number): string {
    const pattern = /--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)/g;
    const limits = Array.from((value ?? '').matchAll(pattern), (match) => Number(match[1]));
    const heapLimit = Math.min(ceilingMib, ...limits.filter((limit) => Number.isFinite(limit) && limit > 0));
    const retained = (value ?? '').replaceAll(pattern, '').trim();
    return `${retained} --max-old-space-size=${heapLimit}`.trim();
}

export function boundedEnvironment(
    session: ResourceSession,
    source: NodeJS.ProcessEnv,
    processToken: string,
    heapCeilingMib: number,
    tempDirectory: string,
    diskReserveBytes: number
): NodeJS.ProcessEnv {
    return {
        ...source,
        [RESOURCE_SESSION_ENV]: session.token,
        [RESOURCE_ROOT_ENV]: session.root,
        [PROCESS_SESSION_ENV]: processToken,
        TMPDIR: tempDirectory,
        TMP: tempDirectory,
        TEMP: tempDirectory,
        [DISK_RESERVE_ENV]: String(diskReserveBytes / 1024 ** 2),
        NODE_OPTIONS: boundedNodeOptions(source.NODE_OPTIONS, heapCeilingMib),
        CARGO_BUILD_JOBS: boundedPositiveInteger(source.CARGO_BUILD_JOBS, 2),
        RUST_TEST_THREADS: boundedPositiveInteger(source.RUST_TEST_THREADS, 2),
    };
}

function inheritedDiskReserveBytes(env: NodeJS.ProcessEnv): number {
    const inheritedMib = env[DISK_RESERVE_ENV];
    if (inheritedMib === undefined) {
        return DEFAULT_DISK_RESERVE_BYTES;
    }
    const mib = Number(inheritedMib);
    if (!Number.isSafeInteger(mib) || mib < 1 || !Number.isSafeInteger(mib * 1024 ** 2)) {
        throw new Error(`disk reserve ${DISK_RESERVE_ENV} must be a positive safe integer MiB count`);
    }
    return mib * 1024 ** 2;
}

export function resolveDiskReserveBytes(value: number | undefined, env: NodeJS.ProcessEnv): number {
    const bytes = value ?? inheritedDiskReserveBytes(env);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
        throw new Error('disk reserve must be a positive safe integer byte count');
    }
    return bytes;
}
