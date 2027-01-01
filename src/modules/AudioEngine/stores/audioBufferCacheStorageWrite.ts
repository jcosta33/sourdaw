import { logger } from '#/infra/logger/appLogger';
import {
    runInProjectAudioStorageLock,
    type ProjectAudioStorageLockScope,
    withProjectAudioStorageLock,
} from '#/infra/storage/withProjectAudioStorageLock';

import { PreparedAudioStoragePhaseUnavailableError } from './preparedAudioBufferLifecycle';

import type { FolderPcmSource } from './prepareFolderPcmImport';

export type AudioStorageWriteAdmissionWitness = {
    globalIntentRevision: number;
    intentRevisionById: ReadonlyMap<string, number>;
    preparedTicketSettlements: readonly Promise<void>[];
    preparedTicketSequencesById: ReadonlyMap<string, ReadonlySet<number>>;
};

type PreparedAudioStorageAdmissionTicket = {
    id: string;
    sequence: number;
    settle: () => void;
    settlement: Promise<void>;
    settled: boolean;
};

let globalAudioStorageIntentRevision = 0;
let nextAudioStorageIntentRevision = 0;
const audioStorageIntentRevisionById = new Map<string, number>();
let nextPreparedAudioStorageTicketSequence = 0;
const activePreparedAudioStorageTicketsById = new Map<string, Set<PreparedAudioStorageAdmissionTicket>>();

export function recordAudioStorageIntent(ids: readonly string[]): void {
    for (const id of new Set(ids)) {
        abortFolderPcmCommit(id);
        audioStorageIntentRevisionById.set(id, ++nextAudioStorageIntentRevision);
    }
}

export function recordProjectAudioStorageTransitionIntent(): void {
    for (const id of folderPcmCommitById.keys()) {
        abortFolderPcmCommit(id);
    }
    globalAudioStorageIntentRevision += 1;
}

export function readAudioStorageTransitionRevision(): number {
    return globalAudioStorageIntentRevision;
}

function beginPreparedAudioStorageAdmission(id: string): PreparedAudioStorageAdmissionTicket {
    let settleResolve: (() => void) | undefined;
    function settle(): void {
        if (settleResolve) {
            settleResolve();
        }
    }
    const settlement = new Promise<void>((resolve) => {
        settleResolve = resolve;
    });
    const ticket: PreparedAudioStorageAdmissionTicket = {
        id,
        sequence: ++nextPreparedAudioStorageTicketSequence,
        settle,
        settlement,
        settled: false,
    };
    const activeTickets =
        activePreparedAudioStorageTicketsById.get(id) ?? new Set<PreparedAudioStorageAdmissionTicket>();
    activeTickets.add(ticket);
    activePreparedAudioStorageTicketsById.set(id, activeTickets);
    return ticket;
}

function finishPreparedAudioStorageAdmission(ticket: PreparedAudioStorageAdmissionTicket): void {
    if (ticket.settled) {
        return;
    }
    ticket.settled = true;
    ticket.settle();
    const activeTickets = activePreparedAudioStorageTicketsById.get(ticket.id);
    activeTickets?.delete(ticket);
    if (activeTickets?.size === 0) {
        activePreparedAudioStorageTicketsById.delete(ticket.id);
    }
}

export function captureAudioStorageWriteAdmission(ids: readonly string[]): AudioStorageWriteAdmissionWitness {
    const uniqueIds = Array.from(new Set(ids));
    const intentRevisionById = new Map<string, number>();
    const preparedTicketSettlements: Promise<void>[] = [];
    const preparedTicketSequencesById = new Map<string, ReadonlySet<number>>();
    for (const id of uniqueIds) {
        intentRevisionById.set(id, audioStorageIntentRevisionById.get(id) ?? 0);
        const sequences = new Set<number>();
        const activeTickets = activePreparedAudioStorageTicketsById.get(id);
        if (activeTickets) {
            for (const ticket of activeTickets) {
                preparedTicketSettlements.push(ticket.settlement);
                sequences.add(ticket.sequence);
            }
        }
        preparedTicketSequencesById.set(id, sequences);
    }
    return {
        globalIntentRevision: globalAudioStorageIntentRevision,
        intentRevisionById,
        preparedTicketSettlements,
        preparedTicketSequencesById,
    };
}

function arePreparedTicketsCurrent(
    activeTickets: ReadonlySet<PreparedAudioStorageAdmissionTicket>,
    capturedSequences: ReadonlySet<number>,
    requireCapturedTicketsSettled: boolean
): boolean {
    if (requireCapturedTicketsSettled) {
        for (const ticket of activeTickets) {
            if (capturedSequences.has(ticket.sequence)) {
                return false;
            }
        }
    }
    for (const ticket of activeTickets) {
        if (!capturedSequences.has(ticket.sequence)) {
            return false;
        }
    }
    return true;
}

export function isAudioStorageWriteAdmissionCurrent(
    witness: AudioStorageWriteAdmissionWitness,
    requireCapturedTicketsSettled = false
): boolean {
    if (globalAudioStorageIntentRevision !== witness.globalIntentRevision) {
        return false;
    }
    for (const [id, intentRevision] of witness.intentRevisionById) {
        if ((audioStorageIntentRevisionById.get(id) ?? 0) !== intentRevision) {
            return false;
        }
        const capturedSequences = witness.preparedTicketSequencesById.get(id) ?? new Set<number>();
        const activeTickets = activePreparedAudioStorageTicketsById.get(id);
        if (!activeTickets) {
            continue;
        }
        if (!arePreparedTicketsCurrent(activeTickets, capturedSequences, requireCapturedTicketsSettled)) {
            return false;
        }
    }
    return true;
}

export function runAudioStorageWrite<TResult>(
    scope: ProjectAudioStorageLockScope | undefined,
    operation: (activeScope: ProjectAudioStorageLockScope) => Promise<TResult>
): Promise<TResult> {
    if (scope !== undefined) {
        return runInProjectAudioStorageLock(scope, () => operation(scope));
    }
    return withProjectAudioStorageLock((activeScope) =>
        runInProjectAudioStorageLock(activeScope, () => operation(activeScope))
    );
}

export type RunPreparedAudioStoragePhase = <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;

export function runPreparedAudioStoragePhase<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    let operationStarted = false;
    return withProjectAudioStorageLock((scope) => {
        operationStarted = true;
        return runInProjectAudioStorageLock(scope, operation);
    }).catch((error: unknown) => {
        if (operationStarted) {
            throw error;
        }
        throw new PreparedAudioStoragePhaseUnavailableError(error);
    });
}

function hasWebLocks(): boolean {
    const environment: { navigator?: { locks?: unknown } } = globalThis;
    return environment.navigator?.locks !== undefined;
}

export function runPreparedAudioStorageWrite<TResult>(
    id: string,
    operation: (runStoragePhase: RunPreparedAudioStoragePhase) => Promise<TResult>
): Promise<TResult> {
    const ticket = beginPreparedAudioStorageAdmission(id);
    if (!hasWebLocks()) {
        return Promise.reject<TResult>(new Error('Project audio storage requires the Web Locks API')).finally(() =>
            finishPreparedAudioStorageAdmission(ticket)
        );
    }
    let result: Promise<TResult>;
    try {
        result = operation(runPreparedAudioStoragePhase);
    } catch (error) {
        finishPreparedAudioStorageAdmission(ticket);
        throw error;
    }
    return result.finally(() => finishPreparedAudioStorageAdmission(ticket));
}

let nextPersistenceGeneration = 0;
const persistenceGenerationById = new Map<string, number>();
const folderPcmCommitById = new Map<string, IDBTransaction>();

function abortFolderPcmCommit(id: string): void {
    const transaction = folderPcmCommitById.get(id);
    if (transaction) {
        abortAudioWrite(transaction);
    }
}

export function abortAudioWrite(transaction: IDBTransaction): void {
    try {
        transaction.abort();
    } catch (error) {
        // Revocation can arrive after IndexedDB has settled the transaction.
        if (error instanceof DOMException && error.name === 'InvalidStateError') {
            return;
        }
        logger.warn('[audioBufferCache] Could not abort audio storage write', { error });
    }
}

export function claimPersistenceGeneration(id: string): number {
    abortFolderPcmCommit(id);
    const generation = ++nextPersistenceGeneration;
    persistenceGenerationById.set(id, generation);
    return generation;
}

export function isPersistenceGenerationCurrent(id: string, generation: number): boolean {
    return persistenceGenerationById.get(id) === generation;
}

export function releasePersistenceGeneration(id: string, generation: number): void {
    if (persistenceGenerationById.get(id) === generation) {
        persistenceGenerationById.delete(id);
    }
}

export function hasActivePersistenceGeneration(id: string): boolean {
    return persistenceGenerationById.has(id);
}

export function clearPersistenceGenerations(): void {
    persistenceGenerationById.clear();
}

export type FolderPcmCommitEntry = Readonly<{
    id: string;
    source: Readonly<{ folderPcm?: Pick<FolderPcmSource, 'signal'> }>;
}>;

let folderPcmPersistenceTail = Promise.resolve();

export async function withFolderPcmPersistenceTurn(operation: () => Promise<boolean>): Promise<boolean> {
    const previous = folderPcmPersistenceTail;
    const turn = Promise.withResolvers<void>();
    folderPcmPersistenceTail = turn.promise;
    try {
        await previous;
        return await operation();
    } finally {
        turn.resolve();
    }
}

export function registerFolderPcmCommit(
    entries: readonly FolderPcmCommitEntry[],
    transaction: IDBTransaction,
    revoke: () => void
): () => void {
    const signals = new Set<AbortSignal>();
    for (const { id, source } of entries) {
        folderPcmCommitById.set(id, transaction);
        const signal = source.folderPcm?.signal;
        if (signal) {
            signals.add(signal);
        }
    }
    for (const signal of signals) {
        signal.addEventListener('abort', revoke, { once: true });
    }
    return () => {
        for (const signal of signals) {
            signal.removeEventListener('abort', revoke);
        }
        for (const { id } of entries) {
            if (folderPcmCommitById.get(id) === transaction) {
                folderPcmCommitById.delete(id);
            }
        }
    };
}
