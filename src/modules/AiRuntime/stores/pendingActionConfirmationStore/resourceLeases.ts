import { logger } from '#/infra/logger/appLogger';

import { PENDING_ACTION_CONFIRMATION_RETENTION_POLICY } from '../../models/AgentRetentionPolicy';

import type { ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import type { PendingActionResourceLease, PendingCommandBatch } from './types';

const MAX_PREPARED_RESOURCE_BYTES = PENDING_ACTION_CONFIRMATION_RETENTION_POLICY.maxBytes ?? Number.POSITIVE_INFINITY;

type PendingActionResourceLeaseDisposition = 'pending' | 'prepared' | 'discard' | 'retain';

type PendingActionResourceReleaseAuthority = 'generic' | 'proven-noncommit';

type PendingActionResourceLeaseEntry = {
    lease: PendingActionResourceLease;
    boundActions: ExecutableRuntimeAction[];
    disposition: PendingActionResourceLeaseDisposition;
    commitInFlight: Promise<void> | null;
    releaseInFlight: Promise<void> | null;
    retainInFlight: Promise<void> | null;
};

const pendingActionResourceLeases = new Map<string, PendingActionResourceLeaseEntry>();

type DetachedPendingActionResourceCleanupEntry = {
    lease: PendingActionResourceLease;
    releaseInFlight: Promise<void> | null;
    automaticAttempts: number;
};

const MAX_AUTOMATIC_DETACHED_RELEASE_ATTEMPTS = 2;

const detachedPendingActionResourceCleanups = new Map<
    PendingActionResourceLease,
    DetachedPendingActionResourceCleanupEntry
>();

export function reportResourceReleaseFailure(error: unknown): void {
    logger.error(
        new Error('Confirmed AI action resource cleanup failed; the durable lease remains retryable', {
            cause: error,
        })
    );
}

async function releaseDetachedPendingActionResource(entry: DetachedPendingActionResourceCleanupEntry): Promise<void> {
    if (entry.releaseInFlight || !detachedPendingActionResourceCleanups.has(entry.lease)) {
        return;
    }
    entry.automaticAttempts += 1;
    try {
        entry.releaseInFlight = Promise.resolve(entry.lease.release());
    } catch (error) {
        entry.releaseInFlight = Promise.resolve().then(() => {
            throw error;
        });
    }
    try {
        await entry.releaseInFlight;
        detachedPendingActionResourceCleanups.delete(entry.lease);
    } catch (error) {
        reportResourceReleaseFailure(error);
    } finally {
        entry.releaseInFlight = null;
    }
    if (
        detachedPendingActionResourceCleanups.has(entry.lease) &&
        entry.automaticAttempts < MAX_AUTOMATIC_DETACHED_RELEASE_ATTEMPTS
    ) {
        queueMicrotask(() => {
            void releaseDetachedPendingActionResource(entry);
        });
    }
}

export function retainRejectedPendingActionResource(lease: PendingActionResourceLease): void {
    const existing = detachedPendingActionResourceCleanups.get(lease);
    const entry = existing ?? { lease, releaseInFlight: null, automaticAttempts: 0 };
    detachedPendingActionResourceCleanups.set(lease, entry);
    void releaseDetachedPendingActionResource(entry);
}

export function retryDetachedPendingActionResourceCleanups(): void {
    for (const entry of detachedPendingActionResourceCleanups.values()) {
        if (entry.releaseInFlight || [...deferredStemCleanups.values()].includes(entry)) {
            continue;
        }
        entry.automaticAttempts = 0;
        void releaseDetachedPendingActionResource(entry);
    }
}

function getPreparedResourceBytes(): number {
    const leases = new Set<PendingActionResourceLease>();
    for (const entry of pendingActionResourceLeases.values()) {
        leases.add(entry.lease);
    }
    for (const lease of detachedPendingActionResourceCleanups.keys()) {
        leases.add(lease);
    }
    let total = 0;
    for (const lease of leases) {
        if (!Number.isSafeInteger(lease.bytes) || lease.bytes < 0) {
            return MAX_PREPARED_RESOURCE_BYTES + 1;
        }
        total += lease.bytes;
        if (total > MAX_PREPARED_RESOURCE_BYTES) {
            return MAX_PREPARED_RESOURCE_BYTES + 1;
        }
    }
    return total;
}

export function pendingActionResourceLeaseFits(lease: PendingActionResourceLease): boolean {
    if (!Number.isSafeInteger(lease.bytes) || lease.bytes < 0) {
        return false;
    }
    return getPreparedResourceBytes() + lease.bytes <= MAX_PREPARED_RESOURCE_BYTES;
}

export function registerPendingActionResourceLease(
    confirmationId: string,
    lease: PendingActionResourceLease,
    boundActions: ExecutableRuntimeAction[]
): void {
    pendingActionResourceLeases.set(confirmationId, {
        lease,
        boundActions: structuredClone(boundActions),
        disposition: 'pending',
        commitInFlight: null,
        releaseInFlight: null,
        retainInFlight: null,
    });
}

const deferredStemCleanups = new Map<string, DetachedPendingActionResourceCleanupEntry>();

type StemLeaseReplacementInput = {
    sourceId: string;
    destinationId: string;
    expectedBytes: number;
    expectedActions: ExecutableRuntimeAction[];
    retainedActions: ExecutableRuntimeAction[];
    partitionRequired: boolean;
};

function canReplaceStemLease(entry: PendingActionResourceLeaseEntry, input: StemLeaseReplacementInput): boolean {
    if (
        entry.disposition !== 'pending' ||
        entry.commitInFlight !== null ||
        entry.releaseInFlight !== null ||
        entry.retainInFlight !== null
    ) {
        return false;
    }
    if (
        entry.lease.bytes !== input.expectedBytes ||
        JSON.stringify(entry.boundActions) !== JSON.stringify(input.expectedActions)
    ) {
        return false;
    }
    return !pendingActionResourceLeases.has(input.destinationId) && !deferredStemCleanups.has(input.destinationId);
}

function partitionStemLease(entry: PendingActionResourceLeaseEntry, input: StemLeaseReplacementInput) {
    if (!input.partitionRequired) {
        return { kept: entry.lease, excluded: null };
    }
    const partition = entry.lease.partitionPreparedStems?.(input.retainedActions);
    if (
        !partition ||
        !partition.excluded ||
        (partition.kept?.bytes ?? 0) + partition.excluded.bytes !== entry.lease.bytes
    ) {
        return null;
    }
    return partition;
}

export function replacePendingStemResourceLease(
    input: StemLeaseReplacementInput
): { rollback: () => void; commit: () => void } | null {
    const entry = pendingActionResourceLeases.get(input.sourceId);
    if (!entry || !canReplaceStemLease(entry, input)) {
        return null;
    }
    const partition = partitionStemLease(entry, input);
    if (!partition) {
        return null;
    }
    const { kept, excluded } = partition;
    const retainedEntry =
        kept === null ? null : { ...entry, lease: kept, boundActions: structuredClone(input.retainedActions) };
    const cleanup = excluded === null ? null : { lease: excluded, releaseInFlight: null, automaticAttempts: 0 };
    pendingActionResourceLeases.delete(input.sourceId);
    if (retainedEntry) {
        pendingActionResourceLeases.set(input.destinationId, retainedEntry);
    }
    if (cleanup) {
        detachedPendingActionResourceCleanups.set(cleanup.lease, cleanup);
        deferredStemCleanups.set(input.destinationId, cleanup);
    }
    return {
        commit: () => {
            if (!cleanup) {
                return;
            }
            queueMicrotask(() => {
                if (deferredStemCleanups.get(input.destinationId) !== cleanup) {
                    return;
                }
                deferredStemCleanups.delete(input.destinationId);
                void releaseDetachedPendingActionResource(cleanup);
            });
        },
        rollback: () => {
            pendingActionResourceLeases.delete(input.destinationId);
            pendingActionResourceLeases.set(input.sourceId, entry);
            if (cleanup) {
                detachedPendingActionResourceCleanups.delete(cleanup.lease);
                deferredStemCleanups.delete(input.destinationId);
            }
        },
    };
}

export function releaseAllPendingActionResourceLeases(): void {
    for (const confirmationId of pendingActionResourceLeases.keys()) {
        void releasePendingActionResourceLease(confirmationId).catch(reportResourceReleaseFailure);
    }
    retryDetachedPendingActionResourceCleanups();
}

export async function releasePendingActionResourceLease(
    confirmationId: string,
    authority: PendingActionResourceReleaseAuthority = 'generic'
): Promise<void> {
    const entry = pendingActionResourceLeases.get(confirmationId);
    if (!entry || entry.disposition === 'retain' || (entry.disposition === 'prepared' && authority === 'generic')) {
        return;
    }
    entry.disposition = 'discard';
    if (!entry.releaseInFlight) {
        try {
            entry.releaseInFlight = Promise.resolve(entry.lease.release());
        } catch (error) {
            entry.releaseInFlight = Promise.resolve().then(() => {
                throw error;
            });
        }
        entry.releaseInFlight = entry.releaseInFlight.finally(() => {
            if (pendingActionResourceLeases.get(confirmationId) === entry) {
                entry.releaseInFlight = null;
            }
        });
    }
    await entry.releaseInFlight;
    if (pendingActionResourceLeases.get(confirmationId) === entry) {
        pendingActionResourceLeases.delete(confirmationId);
    }
}

/** Persist resource recovery ownership before the project command may commit. */
export async function preparePendingActionResourceLeaseForCommit(
    confirmationId: string,
    commandBatch?: PendingCommandBatch
): Promise<void> {
    await pendingActionResourceLeases.get(confirmationId)?.lease.prepareForCommit?.(commandBatch);
}

/** Mark a prepared resource recovery executable only after the command produced a verified commit receipt. */
export async function commitPendingActionResourceLease(confirmationId: string): Promise<void> {
    const entry = pendingActionResourceLeases.get(confirmationId);
    if (!entry) {
        return;
    }
    if (entry.disposition === 'discard') {
        throw new Error('Confirmed AI action resource cleanup already owns this lease');
    }
    entry.disposition = 'retain';
    entry.commitInFlight ??= Promise.resolve()
        .then(() => entry.lease.commit?.())
        .finally(() => {
            if (pendingActionResourceLeases.get(confirmationId) === entry) {
                entry.commitInFlight = null;
            }
        });
    await entry.commitInFlight;
}

export function protectPendingActionResourceLease(confirmationId: string): void {
    const entry = pendingActionResourceLeases.get(confirmationId);
    if (!entry || entry.disposition === 'discard' || entry.disposition === 'retain') {
        return;
    }
    entry.disposition = 'prepared';
    entry.lease.protect?.();
}

type SettlePendingActionResourceLeaseInput = {
    confirmationId: string;
    disposition: 'discard' | 'retain' | 'transfer';
};

export async function settlePendingActionResourceLease(input: SettlePendingActionResourceLeaseInput): Promise<void> {
    if (input.disposition === 'discard') {
        await releasePendingActionResourceLease(input.confirmationId, 'proven-noncommit');
        return;
    }
    const entry = pendingActionResourceLeases.get(input.confirmationId);
    if (!entry) {
        return;
    }
    if (entry.disposition === 'discard') {
        return;
    }
    entry.disposition = 'retain';
    const settle = input.disposition === 'transfer' ? (entry.lease.transfer ?? entry.lease.retain) : entry.lease.retain;
    entry.retainInFlight ??= Promise.resolve()
        .then(() => settle?.())
        .then(() => {
            if (pendingActionResourceLeases.get(input.confirmationId) === entry) {
                pendingActionResourceLeases.delete(input.confirmationId);
            }
            return undefined;
        })
        .finally(() => {
            if (pendingActionResourceLeases.get(input.confirmationId) === entry) {
                entry.retainInFlight = null;
            }
        });
    await entry.retainInFlight;
}

/** Settle without replacing the caller's primary outcome; failed leases stay registered for retry. */
export async function settlePendingActionResourceLeaseBestEffort(
    input: SettlePendingActionResourceLeaseInput
): Promise<void> {
    try {
        await settlePendingActionResourceLease(input);
    } catch (error) {
        reportResourceReleaseFailure(error);
    }
}
