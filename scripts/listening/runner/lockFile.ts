import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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

/**
 * Why the lock was refused: `live`, someone holds it, is taking it over or just did; `invalid`,
 * the file is not a lock; `stale`, an interrupted takeover left a claim to remove by hand.
 */
export class LockRefusal extends HarnessError {
    readonly kind: 'live' | 'invalid' | 'stale';

    constructor(kind: LockRefusal['kind'], message: string) {
        super(message);
        this.kind = kind;
    }
}

function hasCode(error: unknown, code: string): boolean {
    return error instanceof Error && 'code' in error && error.code === code;
}

/** Creates the file with its whole content or not at all; false when it already exists. */
function createExclusive(path: string, content: LockContent): boolean {
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temporary, `${JSON.stringify(content)}\n`, { flag: 'wx' });
        linkSync(temporary, path);
        return true;
    } catch (error) {
        if (hasCode(error, 'EEXIST')) {
            return false;
        }
        throw error;
    } finally {
        rmSync(temporary, { force: true });
    }
}

function readIfPresent(path: string): string | null {
    try {
        return readFileSync(path, 'utf8');
    } catch (error) {
        if (hasCode(error, 'ENOENT')) {
            return null;
        }
        throw error;
    }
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

function releasedWhileChecked(path: string): LockRefusal {
    return new LockRefusal('live', `${path} was released while it was being checked; run again.`);
}

/** Why a claim that already exists stops this takeover. */
function refuseExistingClaim(path: string, claim: string, isAlive: (pid: number) => boolean): LockRefusal {
    const text = readIfPresent(claim);
    if (text === null) {
        return new LockRefusal(
            'live',
            `Another process is taking over the stale lock ${path}; run again after it ends.`
        );
    }
    const state = classifyLock(text, isAlive);
    const interrupted = `A takeover of the stale lock ${path} was interrupted`;
    if (state.kind === 'unreadable') {
        return new LockRefusal(
            'stale',
            `${interrupted}. Check that no listening run is alive, then remove ${claim} by hand and run again.`
        );
    }
    const { pid } = state.holder;
    if (state.kind === 'live') {
        return new LockRefusal(
            'live',
            `Another process (pid ${pid}) appears to be taking over the stale lock ${path}; run again after it ends. If pid ${pid} is not a listening run (\`ps -p ${pid} -o command\`), remove ${claim} by hand and run again.`
        );
    }
    return new LockRefusal(
        'stale',
        `${interrupted} by pid ${pid}, which is gone. Remove ${claim} by hand once that process is gone, then run again.`
    );
}

function takeOverStale(path: string, staleText: string, content: LockContent, isAlive: (pid: number) => boolean): void {
    // The claim is named after the dead lock's text, so only its creator may replace that text,
    // and a later claimer of it reads different text. The lock path is never absent meanwhile,
    // so no fresh create can slip in.
    const claim = `${path}.takeover-${createHash('sha256').update(staleText).digest('hex').slice(0, 16)}`;
    if (!createExclusive(claim, content)) {
        throw refuseExistingClaim(path, claim, isAlive);
    }
    try {
        const current = readIfPresent(path);
        if (current === null) {
            throw releasedWhileChecked(path);
        }
        if (current !== staleText) {
            throw new LockRefusal('live', `Another process took over ${path} first; run again after it ends.`);
        }
        renameSync(claim, path);
    } catch (error) {
        rmSync(claim, { force: true });
        throw error;
    }
}

export function acquireLock(path: string, scenario: string, isAlive = isProcessAlive): HeldLock {
    if (path === LIVE_CAPTURE_LOCK) {
        refuseUnderTest('Taking the host-wide live-capture lock');
    }
    mkdirSync(dirname(path), { recursive: true });
    const content: LockContent = { pid: process.pid, startedAt: new Date().toISOString(), scenario };
    let tookOverStale: LockContent | null = null;
    if (!createExclusive(path, content)) {
        const text = readIfPresent(path);
        if (text === null) {
            throw releasedWhileChecked(path);
        }
        const state = classifyLock(text, isAlive);
        if (state.kind === 'live') {
            throw new LockRefusal('live', `Another live capture holds ${path}: ${describeHolder(state.holder)}.`);
        }
        if (state.kind === 'unreadable') {
            throw new LockRefusal(
                'invalid',
                `${path} exists but is not a valid lock; remove it by hand after checking.`
            );
        }
        takeOverStale(path, text, content, isAlive);
        console.error(`Stale live-capture lock from ${describeHolder(state.holder)}; taking it over.`);
        tookOverStale = state.holder;
    }
    return {
        path,
        tookOverStale,
        release: () => releaseLock(path, isAlive),
    };
}
