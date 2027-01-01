import type { GuardMonitorStop, GuardOriginalEvidence } from '../guardFailureReceipt.ts';
import type { ProcessGroupSnapshot } from '../processSnapshot.ts';
import type { ResourceProfile } from '../resourceGuardBudgets.ts';
import type { ProcessTreeHost, ProcessTreeSnapshot } from '../resourceGuardProcessTree.ts';
import type { StorageRecoveryPorts } from '../resourceGuardStorage.ts';

export const RESOURCE_SESSION_ENV = 'SOURDAW_RESOURCE_SESSION';
export const PROCESS_SESSION_ENV = 'SOURDAW_PROCESS_SESSION';
export const MAX_CONSECUTIVE_PROCESS_SAMPLER_FAILURES = 12;
export const retainedStorageDiagnostic = '; guard storage retained: ownership or process-tree exit unproved';

export type LockOwner = {
    token: string;
    pid: number;
    cwd: string;
    command: string;
    startedAt: string;
    processStartedAt: string;
};

export type ReservationOwner = LockOwner & {
    reservedRssBytes: number;
    processToken?: string;
    orphanUntil?: number;
};

export type ReservationState = ProcessTreeSnapshot & {
    recordedAt: number;
    processToken: string;
};

export type ReservationRecord = ReservationOwner & Partial<ReservationState>;

export type ResourceLock = {
    path: string;
    token: string;
    release: () => void;
};

export type ResourceSession = {
    root: string;
    reservationPath: string;
    token: string;
    owned: boolean;
    release: () => void;
};

export type GroupSnapshot = ProcessGroupSnapshot;

export type GuardTerminationDiagnostic = {
    childCode: number | null;
    childSignal: NodeJS.Signals | null;
    interruptedSignal: NodeJS.Signals | null;
    parentPid: number;
    childPid: number | null;
    childStartedAt?: string;
    processGroup: GroupSnapshot;
};

export type GuardedCommandResult = {
    code: number | null;
    signal: NodeJS.Signals | null;
    reason?: 'leak' | 'memory' | 'monitor' | 'pressure' | 'signal' | 'timeout';
    output: string;
    omittedBytes: number;
    peakRssBytes: number;
    maxRssBytes: number;
    durationMs: number;
    retainedStorage?: { path: string; reason: string };
    census?: string;
    cleanupUnproved?: true;
    refusedBeforeStart?: true;
    cleanupEvidence?: Omit<GuardOriginalEvidence, 'reason'>;
    termination?: GuardTerminationDiagnostic;
    monitorStop?: GuardMonitorStop;
};

export type GuardedCommandInput = {
    command: string;
    args: string[];
    profile: ResourceProfile;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    maxRssBytes?: number;
    timeoutMs?: number;
    processSnapshot?: typeof import('../processSnapshot.ts').captureProcessGroupSnapshot;
    outputLimitBytes?: number;
    showOutput?: boolean;
    availableMemoryBytes?: number;
    memorySampler?: () => number | undefined;
    memoryReserveBytes?: number;
    sampleIntervalMs?: number;
    hostSampleIntervalMs?: number;
    admissionRoot?: string;
    admissionWaitIntervalMs?: number;
    storageRoot?: string;
    diskReserveBytes?: number;
    diskSampler?: (path: string) => number | undefined;
    storageFactory?: typeof import('../resourceGuardStorage.ts').createGuardStorage;
    storageHost?: Partial<StorageRecoveryPorts>;
    processHost?: ProcessTreeHost;
};

export type GuardStorage = ReturnType<typeof import('../resourceGuardStorage.ts').createGuardStorage>;
export type GuardStorageVerdict = 'alive' | 'dead' | 'unknown';
export type GuardEvidenceState = { verdict: GuardStorageVerdict | undefined };

export function isCleanExit(result: GuardedCommandResult): boolean {
    return result.code === 0 && result.reason === undefined;
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function isFileSystemError(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
