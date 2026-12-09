import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ProcessGroupSnapshot } from './processSnapshot.ts';

export const VITEST_PROGRESS_ENV = 'SOURDAW_VITEST_PROGRESS';

type ProgressEvent =
    | 'wrapper-entry'
    | 'runner-start'
    | 'module-queued'
    | 'worker-setup'
    | 'module-collected'
    | 'case-ready'
    | 'modules-in-flight'
    | 'module-ended'
    | 'run-end'
    | 'scan'
    | 'module-failure';

const MAX_IN_FLIGHT_MODULES = 16;

/** Latest event per stage; slots are independent and do not form a correlated timeline. */
export function recordVitestProgress(
    event: ProgressEvent,
    detail = '',
    observation?: { monotonicNs: string; processGroup: ProcessGroupSnapshot },
    caseStatus?: { state: string; mode: string },
    modules?: readonly string[]
): void {
    const directory = process.env[VITEST_PROGRESS_ENV];
    if (!directory) {
        return;
    }
    recordVitestProgressAt(directory, event, detail, observation, caseStatus, modules);
}

export function recordVitestProgressAt(
    directory: string,
    event: ProgressEvent,
    detail = '',
    observation?: { monotonicNs: string; processGroup: ProcessGroupSnapshot },
    caseStatus?: { state: string; mode: string },
    modules?: readonly string[]
): void {
    const temporary = join(directory, `.${event}-${process.pid % 16}.tmp`);
    let owned = false;
    try {
        const record: {
            event: ProgressEvent;
            recordedAt: string;
            monotonicNs: string;
            pid: number;
            parentPid: number;
            detail: string;
            observation?: { monotonicNs: string; processGroup: ProcessGroupSnapshot };
            caseStatus?: { state: string; mode: string };
            modules?: string[];
        } = {
            event,
            recordedAt: new Date().toISOString(),
            monotonicNs: process.hrtime.bigint().toString(),
            pid: process.pid,
            parentPid: process.ppid,
            detail: detail.slice(0, 512),
        };
        if (observation !== undefined) {
            record.observation = observation;
        }
        if (caseStatus !== undefined) {
            record.caseStatus = caseStatus;
        }
        if (modules !== undefined) {
            record.modules = modules.slice(0, MAX_IN_FLIGHT_MODULES).map((module) => module.slice(0, 512));
        }
        writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
        owned = true;
        renameSync(temporary, join(directory, `${event}.json`));
    } catch {
        // Diagnostics must never change test execution.
        if (owned) {
            try {
                rmSync(temporary, { force: true });
            } catch {
                /* Best effort. */
            }
        }
    }
}

export function createVitestProgress(env: NodeJS.ProcessEnv): string | undefined {
    try {
        const root = env.SOURDAW_VITEST_DIAGNOSTICS_DIR ?? join(homedir(), '.cache', 'sourdaw', 'vitest-progress');
        mkdirSync(root, { recursive: true, mode: 0o700 });
        return mkdtempSync(join(root, 'vitest-progress-'));
    } catch {
        return undefined;
    }
}

export function summarizeVitestProgress(directory: string): string {
    try {
        const names = readdirSync(directory)
            .filter((name) => name.endsWith('.json'))
            .sort();
        const records = names.map((name) => readFileSync(join(directory, name), 'utf8'));
        return records.join('\n');
    } catch {
        return 'progress unavailable';
    }
}

export function removeVitestProgress(directory: string): void {
    try {
        rmSync(directory, { recursive: true, force: true });
    } catch {
        // A retained journal is preferable to changing the result.
    }
}
