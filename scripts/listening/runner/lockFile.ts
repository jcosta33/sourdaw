import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

import { isRecord } from '../dsp';

import { describeError, HarnessError } from './harnessError';
import { refuseUnderTest } from './hostInterlock';

/**
 * A live capture records everything the system plays, so two sessions must never
 * overlap. The lock names its holder; a holder whose process is gone is stale.
 */
export const LIVE_CAPTURE_LOCK = '/Volumes/Development/.agents/artifacts/sourdaw/listening/.live-capture.lock';

export type LockContent = { pid: number; startedAt: string; scenario: string };

export type LockState =
    | { kind: 'live'; holder: LockContent }
    | { kind: 'stale'; holder: LockContent }
    | { kind: 'unreadable'; text: string };

function isLockContent(value: unknown): value is LockContent {
    if (!isRecord(value)) {
        return false;
    }
    return (
        typeof value.pid === 'number' &&
        Number.isInteger(value.pid) &&
        value.pid > 0 &&
        typeof value.startedAt === 'string' &&
        typeof value.scenario === 'string'
    );
}

/** Pure: decides what an existing lock file means, given a liveness probe. */
export function classifyLock(text: string, isAlive: (pid: number) => boolean): LockState {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { kind: 'unreadable', text };
    }
    if (!isLockContent(parsed)) {
        return { kind: 'unreadable', text };
    }
    return { kind: isAlive(parsed.pid) ? 'live' : 'stale', holder: parsed };
}

/** Signal 0 probes without delivering; EPERM means the process exists under another user. */
export function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'EPERM';
    }
}

export type HeldLock = {
    path: string;
    /** The dead holder this run took over, if any. */
    tookOverStale: LockContent | null;
    release: () => void;
};

function tryCreate(path: string, content: LockContent): boolean {
    let descriptor: number;
    try {
        descriptor = openSync(path, 'wx');
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
            return false;
        }
        throw error;
    }
    try {
        writeSync(descriptor, `${JSON.stringify(content)}\n`);
    } finally {
        closeSync(descriptor);
    }
    return true;
}

function describeHolder(holder: LockContent): string {
    return `pid ${holder.pid}, scenario "${holder.scenario}", started ${holder.startedAt}`;
}

/** Removes the lock only when this process wrote it. */
function releaseLock(path: string, isAlive: (pid: number) => boolean): void {
    let text: string;
    try {
        text = readFileSync(path, 'utf8');
    } catch (error) {
        console.error(`Live-capture lock ${path} is already gone: ${describeError(error)}`);
        return;
    }
    const current = classifyLock(text, isAlive);
    if ((current.kind === 'live' || current.kind === 'stale') && current.holder.pid === process.pid) {
        unlinkSync(path);
    }
}

export function acquireLock(path: string, scenario: string, isAlive = isProcessAlive): HeldLock {
    if (path === LIVE_CAPTURE_LOCK) {
        refuseUnderTest('Taking the host-wide live-capture lock');
    }
    mkdirSync(dirname(path), { recursive: true });
    const content: LockContent = { pid: process.pid, startedAt: new Date().toISOString(), scenario };
    let tookOverStale: LockContent | null = null;
    if (!tryCreate(path, content)) {
        const state = classifyLock(readFileSync(path, 'utf8'), isAlive);
        if (state.kind === 'live') {
            throw new HarnessError(`Another live capture holds ${path}: ${describeHolder(state.holder)}.`);
        }
        if (state.kind === 'unreadable') {
            throw new HarnessError(`${path} exists but is not a valid lock; remove it by hand after checking.`);
        }
        console.error(`Stale live-capture lock from ${describeHolder(state.holder)}; taking it over.`);
        tookOverStale = state.holder;
        unlinkSync(path);
        if (!tryCreate(path, content)) {
            throw new HarnessError(`Lost the race for ${path} while taking over a stale lock.`);
        }
    }
    return {
        path,
        tookOverStale,
        release: () => releaseLock(path, isAlive),
    };
}
