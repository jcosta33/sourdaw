import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import {
    resolveAdmissionRoot,
    type DefaultAdmissionRootPorts,
} from '../resourceGuardAdmissionRoot.ts';
import { profiles } from '../resourceGuardBudgets.ts';
import type {
    ProcessTreeHost,
    ProcessTreeState,
} from '../resourceGuardProcessTree.ts';
import {
    RESOURCE_SESSION_ENV,
    type ReservationOwner,
    type ReservationState,
    type ResourceLock,
    type ResourceSession,
} from './contracts.ts';
import {
    acquireResourceLock,
    isCurrentProcess,
    RecoveryContention,
} from './lock-state.ts';
import {
    availableMemoryBytes,
    defaultMemoryReserveBytes,
    minimumCommandBudgetBytes,
} from './resource-bounds.ts';
import {
    processStartedAt,
    processTreeHost,
} from './process-census.ts';
import {
    liveReservations,
    readReservation,
    removeReservation,
    reservationWithState,
    resourceReservationRoot,
    writeReservation,
    writeReservationState,
} from './reservations.ts';

export type ResourceSessionInput = {
    root?: string;
    admissionRootPorts?: DefaultAdmissionRootPorts;
    command?: string;
    requiredRssBytes?: number;
    availableMemoryBytes?: number;
    totalMemoryBytes?: number;
    memorySampler?: () => number | undefined;
    processHost?: ProcessTreeHost;
    memoryReserveBytes?: number;
    waitIntervalMs?: number;
    onWait?: (message: string) => void;
    confirmAdmission?: () => boolean;
    processToken?: string;
    orphanTimeoutMs?: number;
};

function inheritedResourceSession(root: string): ResourceSession | undefined {
    const inheritedToken = process.env[RESOURCE_SESSION_ENV];
    if (inheritedToken === undefined) {
        return undefined;
    }
    const path = join(resourceReservationRoot(root), `${inheritedToken}.json`);
    let inherited: ResourceSession | undefined;
    try {
        const owner = readReservation(path);
        if (owner.token === inheritedToken && isCurrentProcess(owner)) {
            inherited = {
                root,
                reservationPath: path,
                token: inheritedToken,
                owned: false,
                release: () => undefined,
            };
        }
    } catch {
        inherited = undefined;
    }
    return inherited;
}

type SessionContext = {
    root: string;
    reservationsRoot: string;
    requiredRssBytes: number;
    reserveBytes: number;
    readAvailableMemory: () => number | undefined;
    processHost: ProcessTreeHost;
    waitIntervalMs: number;
    token: string;
    reservationPath: string;
    owner: ReservationOwner;
};

type SessionAdmissionState = {
    waitReported: boolean;
    admissionChangeReported: boolean;
    recoveryStartedAt: number | undefined;
};

function createSessionContext(input: ResourceSessionInput, root: string): SessionContext {
    const reservationsRoot = resourceReservationRoot(root);
    const requiredRssBytes = Math.max(
        input.requiredRssBytes ?? profiles.focused.maxRssBytes,
        minimumCommandBudgetBytes
    );
    const reserveBytes = input.memoryReserveBytes ?? defaultMemoryReserveBytes;
    const readAvailableMemory = input.memorySampler ?? (() => input.availableMemoryBytes ?? availableMemoryBytes());
    const processHost = input.processHost ?? processTreeHost;
    const waitIntervalMs = input.waitIntervalMs ?? 1_000;
    const token = randomUUID();
    const reservationPath = join(reservationsRoot, `${token}.json`);
    const processStart = processStartedAt(process.pid);
    if (processStart === undefined) {
        throw new Error('cannot identify the current process for validation admission');
    }
    const owner: ReservationOwner = {
        token,
        pid: process.pid,
        cwd: process.cwd(),
        command: input.command ?? process.argv.join(' '),
        startedAt: new Date().toISOString(),
        processStartedAt: processStart,
        reservedRssBytes: requiredRssBytes,
    };
    if (input.processToken !== undefined) {
        owner.processToken = input.processToken;
        owner.orphanUntil = Date.now() + (input.orphanTimeoutMs ?? profiles.focused.timeoutMs);
    }
    return {
        root,
        reservationsRoot,
        requiredRssBytes,
        reserveBytes,
        readAvailableMemory,
        processHost,
        waitIntervalMs,
        token,
        reservationPath,
        owner,
    };
}

function waitForAdmission(waitIntervalMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, waitIntervalMs));
}

function confirmReservation(confirm: (() => boolean) | undefined, reservationPath: string): boolean {
    let confirmed = false;
    try {
        confirmed = confirm?.() ?? true;
    } finally {
        if (!confirmed) {
            removeReservation(reservationPath);
        }
    }
    return confirmed;
}

async function acquireAdmissionLock(
    context: SessionContext,
    input: ResourceSessionInput,
    state: SessionAdmissionState
): Promise<ResourceLock> {
    for (;;) {
        const previousRecoveryStartedAt = state.recoveryStartedAt;
        state.recoveryStartedAt = undefined;
        try {
            return acquireResourceLock({ root: context.root, command: 'validation admission' });
        } catch (error) {
            if (error instanceof RecoveryContention) {
                const now = performance.now();
                const recoveryStartedAt = previousRecoveryStartedAt ?? now;
                state.recoveryStartedAt = recoveryStartedAt;
                if (previousRecoveryStartedAt === undefined) {
                    input.onWait?.(`waiting for validation lock recovery: ${error.message}`);
                }
                if (now - recoveryStartedAt >= 30_000) {
                    throw new Error(
                        `timed out after 30 seconds waiting for validation lock recovery: ${error.message}`,
                        { cause: error }
                    );
                }
            } else if (!(error instanceof Error) || !error.message.startsWith('validation is busy:')) {
                throw error;
            }
            await waitForAdmission(context.waitIntervalMs);
        }
    }
}

function admitWithLock(
    context: SessionContext,
    input: ResourceSessionInput,
    state: SessionAdmissionState
): ResourceSession | undefined {
    const availableBytes = context.readAvailableMemory();
    if (availableBytes === undefined) {
        throw new Error('available memory could not be measured');
    }
    // A reservation records a command's ceiling, not memory it will use. Admission counts
    // only this command's budget plus the system reserve; the running-command monitor
    // still enforces that ceiling and stops on host pressure.
    liveReservations(context.reservationsRoot, context.processHost);
    const requiredAvailableBytes = context.reserveBytes + context.requiredRssBytes;
    let admissionWithdrawn = false;
    if (availableBytes >= requiredAvailableBytes) {
        writeReservation(context.reservationPath, context.owner);
        if (confirmReservation(input.confirmAdmission, context.reservationPath)) {
            return {
                root: context.root,
                reservationPath: context.reservationPath,
                token: context.token,
                owned: true,
                release: () => removeReservation(context.reservationPath),
            };
        }
        admissionWithdrawn = true;
        if (!state.admissionChangeReported) {
            input.onWait?.('waiting for validation capacity: memory changed during admission');
            state.admissionChangeReported = true;
        }
    }
    if (!state.waitReported && !admissionWithdrawn) {
        const availableMiB = Math.floor(availableBytes / 1024 ** 2);
        const requiredMiB = Math.ceil(requiredAvailableBytes / 1024 ** 2);
        input.onWait?.(
            `waiting for validation capacity: ${availableMiB} MiB available, need ${requiredMiB} MiB`
        );
        state.waitReported = true;
    }
    return undefined;
}

export async function enterResourceSession(input: ResourceSessionInput = {}): Promise<ResourceSession> {
    const root = resolveAdmissionRoot(input.root, process.env, input.admissionRootPorts);
    const inherited = inheritedResourceSession(root);
    if (inherited !== undefined) {
        return inherited;
    }

    const context = createSessionContext(input, root);
    const state: SessionAdmissionState = {
        waitReported: false,
        admissionChangeReported: false,
        recoveryStartedAt: undefined,
    };
    for (;;) {
        const lock = await acquireAdmissionLock(context, input, state);
        try {
            const session = admitWithLock(context, input, state);
            if (session !== undefined) {
                return session;
            }
        } finally {
            lock.release();
        }
        await waitForAdmission(context.waitIntervalMs);
    }
}

export function releaseResourceSession(session: ResourceSession): void {
    if (session.owned) {
        session.release();
    }
}

export function setSessionProcessIdentity(session: ResourceSession, processToken: string, childPid: number): void {
    if (!session.owned) {
        return;
    }
    const owner = readReservation(session.reservationPath);
    if (owner.token === session.token && isCurrentProcess(owner)) {
        writeReservationState(session.reservationPath, {
            processToken,
            childPid,
            childStartedAt: processStartedAt(childPid),
            trackedProcesses: [],
        });
    }
}

export function publishTrackedProcesses(session: ResourceSession, tree: ProcessTreeState): boolean {
    if (!session.owned) {
        return true;
    }
    try {
        const owner = reservationWithState(session.reservationPath);
        if (owner.token !== session.token || !isCurrentProcess(owner)) {
            return false;
        }
        const trackedProcesses: Array<{ pid: number; startedAt?: string }> = [];
        for (const [pid, startedAt] of tree.identities) {
            const tracked: { pid: number; startedAt?: string } = { pid };
            if (startedAt !== undefined) {
                tracked.startedAt = startedAt;
            }
            trackedProcesses.push(tracked);
        }
        const invalidatedProcesses: Array<{ pid: number; startedAt: string }> = [];
        for (const [pid, starts] of tree.invalidated) {
            for (const startedAt of starts) {
                invalidatedProcesses.push({ pid, startedAt });
            }
        }
        const pendingProcesses = Array.from(tree.pending, ([pid, pending]) => ({ pid, ...pending }));
        const nextState: Omit<ReservationState, 'recordedAt'> = {
            processToken: owner.processToken ?? 'unowned',
            trackedProcesses,
            invalidatedProcesses,
            pendingProcesses,
        };
        if (owner.childPid !== undefined) {
            nextState.childPid = owner.childPid;
        }
        if (owner.childStartedAt !== undefined) {
            nextState.childStartedAt = owner.childStartedAt;
        }
        writeReservationState(session.reservationPath, nextState);
        return true;
    } catch {
        return false;
    }
}
