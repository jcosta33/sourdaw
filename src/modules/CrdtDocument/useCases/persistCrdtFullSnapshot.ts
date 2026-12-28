import { createCrdtPersistenceReplacementConflictError } from '../errors/CrdtPersistenceReplacementConflictError';
import { DOC_PREFIX_ROOT, type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { getPersistedBaseDocId } from '../models/UnreadableStoredDocument';
import { automergeRepository } from '../repositories/automergeRepository';
import {
    PERSISTENCE_AUTHORITY_KEY,
    type CrdtPersistenceAuthority,
} from '../repositories/crdtPersistence/persistenceAuthorityModel';
import {
    saveAllToIdb,
    type SaveAllToIdbOptions,
    type SaveAllToIdbResult,
} from '../repositories/crdtPersistence/saveAllToIdb';
import { unreadableStoredDocumentsStore } from '../stores/unreadableStoredDocumentsStore';

import {
    type AuthorityCheckResult,
    type CrdtPersistenceQueueState,
    type FlushOutcome,
    type PendingFullSnapshot,
    type PersistenceAttempt,
} from './crdtPersistenceQueueTypes';
import { crdtProjectCompactionState } from './crdtProjectCompactionState';
import {
    reconcileConflictUnreadableRecords,
    type ConflictSnapshotWithUnreadable,
} from './reconcileConflictUnreadableRecords';

type PersistFullSnapshotCallbacks = {
    ensureAuthorityOrDetached: (generation: number, allowDetached: boolean) => Promise<AuthorityCheckResult>;
    checkConflictDetachedOrMerge: (input: {
        expectedAuthority: CrdtPersistenceAuthority;
        conflict: ConflictSnapshotWithUnreadable;
        allowDetached: boolean;
    }) => FlushOutcome | null;
    detachedOutcomeFromCheck: (authorityCheck: AuthorityCheckResult) => FlushOutcome | null;
    assertSamePersistenceMembership: (localDocumentIds: Iterable<DocId>, durableBundle: DocumentBundle) => void;
    recordPersistenceCommit: (
        attempt: PersistenceAttempt,
        authority: CrdtPersistenceAuthority,
        generation: number
    ) => void;
    setCrdtPersistenceAuthority: (authority: CrdtPersistenceAuthority) => void;
    observeSupersededPersistenceCommit: (result: SaveAllToIdbResult) => void;
    getActiveDocIds: () => DocId[];
};

type FullSnapshotCommitMeta = {
    writtenPreservedKeys: Set<string>;
    committedDeletedDocIds: Set<DocId>;
};

type FullSnapshotStepResult =
    | ({ kind: 'committed' } & FullSnapshotCommitMeta)
    | { kind: 'outcome'; outcome: FlushOutcome }
    | { kind: 'retry'; pending: PendingFullSnapshot };

function computeWrittenPreservedKeys(
    bundle: DocumentBundle,
    preservedRecords: ReadonlyMap<string, unknown> | undefined
): Set<string> {
    const writtenKeys = new Set<string>();
    if (!preservedRecords || preservedRecords.size === 0) {
        return writtenKeys;
    }
    const writtenBaseDocIds = new Set<DocId>();
    for (const id of bundle.keys()) {
        writtenBaseDocIds.add(getPersistedBaseDocId(id));
    }
    for (const key of preservedRecords.keys()) {
        if (key === PERSISTENCE_AUTHORITY_KEY) {
            continue;
        }
        const baseDocId = getPersistedBaseDocId(key);
        if (baseDocId !== DOC_PREFIX_ROOT && !writtenBaseDocIds.has(baseDocId)) {
            writtenKeys.add(key);
        }
    }
    return writtenKeys;
}

function hasSameDocumentIds(bundle: DocumentBundle, docIds: DocId[]): boolean {
    if (bundle.size !== docIds.length) {
        return false;
    }

    return docIds.every((id) => bundle.has(id));
}

function retainPendingFullSnapshot(state: CrdtPersistenceQueueState, pending: PendingFullSnapshot): void {
    state.pendingFullSnapshot = pending;
    if (pending.headsByDoc) {
        state.exportFrontiers = new Map(pending.headsByDoc);
    }
}

function completePendingFullSnapshot(
    state: CrdtPersistenceQueueState,
    currentPending: PendingFullSnapshot,
    commitMeta: FullSnapshotCommitMeta
): void {
    if (currentPending.generation === state.persistenceGeneration && state.pendingFullSnapshot === currentPending) {
        state.pendingFullSnapshot = null;
        state.persistedBaseDocIds.clear();
        const writtenBaseDocIds = new Set<DocId>();
        for (const id of currentPending.bundle.keys()) {
            state.persistedBaseDocIds.add(id);
            writtenBaseDocIds.add(getPersistedBaseDocId(id));
        }
        let droppedPreserved = false;
        for (const key of Array.from(state.preservedUnreadableRecords.keys())) {
            if (writtenBaseDocIds.has(getPersistedBaseDocId(key))) {
                state.preservedUnreadableRecords.delete(key);
                droppedPreserved = true;
            }
        }
        if (droppedPreserved) {
            state.unreadableStoredDocuments = state.unreadableStoredDocuments.filter(
                (entry) => !writtenBaseDocIds.has(entry.docId)
            );
            unreadableStoredDocumentsStore.set(state.unreadableStoredDocuments);
        }
        state.persistedPreservedRecordKeys = commitMeta.writtenPreservedKeys;
        for (const docId of commitMeta.committedDeletedDocIds) {
            state.pendingDeletedUnreadableDocIds.delete(docId);
        }
        crdtProjectCompactionState.incrementalSaveCount = 0;
    }
}

async function mergeFullSnapshotConflict({
    state,
    expectedAuthority,
    conflict,
    currentPending,
    allowDetached,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    expectedAuthority: CrdtPersistenceAuthority;
    conflict: ConflictSnapshotWithUnreadable;
    currentPending: PendingFullSnapshot;
    allowDetached: boolean;
    callbacks: PersistFullSnapshotCallbacks;
}): Promise<{ kind: 'outcome'; outcome: FlushOutcome } | { kind: 'retry'; pending: PendingFullSnapshot }> {
    if (state.replacementEpoch !== null) {
        throw createCrdtPersistenceReplacementConflictError({
            expected: expectedAuthority,
            actual: conflict.authority,
        });
    }
    const detached = callbacks.checkConflictDetachedOrMerge({ expectedAuthority, conflict, allowDetached });
    if (detached) {
        return { kind: 'outcome', outcome: detached };
    }
    const activeDocIds = callbacks.getActiveDocIds();
    const { readableBundle, applyUnreadableState } = reconcileConflictUnreadableRecords({
        state,
        localDocumentIds: activeDocIds,
        conflict,
    });
    callbacks.assertSamePersistenceMembership(activeDocIds, readableBundle);
    applyUnreadableState();
    await automergeRepository.mergeBundle(readableBundle, {
        shouldCommit: () => currentPending.generation === state.persistenceGeneration,
    });
    if (currentPending.generation !== state.persistenceGeneration) {
        return { kind: 'outcome', outcome: { kind: 'done' } };
    }
    const captured = await automergeRepository.capturePersistenceBundle();
    if (currentPending.generation !== state.persistenceGeneration) {
        return { kind: 'outcome', outcome: { kind: 'done' } };
    }
    state.authority = conflict.authority;
    const updated = { ...currentPending, ...captured };
    retainPendingFullSnapshot(state, updated);
    return { kind: 'retry', pending: updated };
}

async function attemptPersistFullSnapshotStep({
    state,
    currentPending,
    attempt,
    allowDetached,
    generationSignal,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    currentPending: PendingFullSnapshot;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
    generationSignal: AbortSignal;
    callbacks: PersistFullSnapshotCallbacks;
}): Promise<FullSnapshotStepResult> {
    const authorityCheck = await callbacks.ensureAuthorityOrDetached(currentPending.generation, allowDetached);
    const earlyOutcome = callbacks.detachedOutcomeFromCheck(authorityCheck);
    if (earlyOutcome || authorityCheck.kind !== 'ready') {
        return { kind: 'outcome', outcome: earlyOutcome ?? { kind: 'done' } };
    }
    const expectedAuthority = authorityCheck.authority;
    let writtenPreservedRecords: Map<string, unknown> | undefined;
    if (state.replacementEpoch === null && state.preservedUnreadableRecords.size > 0) {
        writtenPreservedRecords = new Map(state.preservedUnreadableRecords);
    }
    const committedDeletedDocIds = new Set(state.pendingDeletedUnreadableDocIds);
    const saveOptions: SaveAllToIdbOptions = {
        expectedAuthority,
        nextEpoch: state.replacementEpoch ?? expectedAuthority.epoch,
        nextRootLineage: state.nextRootLineage ?? expectedAuthority.rootLineage,
        signal: generationSignal,
    };
    if (writtenPreservedRecords) {
        saveOptions.preservedRecords = writtenPreservedRecords;
    }
    const result = await saveAllToIdb(currentPending.bundle, saveOptions);
    if (result.status === 'committed') {
        callbacks.recordPersistenceCommit(attempt, result.authority, currentPending.generation);
    }
    if (currentPending.generation !== state.persistenceGeneration) {
        callbacks.observeSupersededPersistenceCommit(result);
        return { kind: 'outcome', outcome: { kind: 'done' } };
    }
    if (result.status === 'committed') {
        callbacks.setCrdtPersistenceAuthority(result.authority);
        return {
            kind: 'committed',
            writtenPreservedKeys: computeWrittenPreservedKeys(currentPending.bundle, writtenPreservedRecords),
            committedDeletedDocIds,
        };
    }
    return mergeFullSnapshotConflict({
        state,
        expectedAuthority,
        conflict: result,
        currentPending,
        allowDetached,
        callbacks,
    });
}

/** Keep a serialized full bundle pending until its replace transaction commits. */
async function persistFullSnapshot({
    state,
    pending,
    attempt,
    allowDetached,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    pending: PendingFullSnapshot;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
    callbacks: PersistFullSnapshotCallbacks;
}): Promise<FlushOutcome> {
    if (pending.generation !== state.persistenceGeneration) {
        return { kind: 'done' };
    }

    const generationSignal = state.persistenceAbortController.signal;
    let currentPending = pending;
    retainPendingFullSnapshot(state, currentPending);

    let commitMeta: FullSnapshotCommitMeta | null = null;
    try {
        while (currentPending.generation === state.persistenceGeneration) {
            const step = await attemptPersistFullSnapshotStep({
                state,
                currentPending,
                attempt,
                allowDetached,
                generationSignal,
                callbacks,
            });
            if (step.kind === 'outcome') {
                return step.outcome;
            }
            if (step.kind === 'committed') {
                commitMeta = {
                    writtenPreservedKeys: step.writtenPreservedKeys,
                    committedDeletedDocIds: step.committedDeletedDocIds,
                };
                break;
            }
            currentPending = step.pending;
        }
    } catch (error: unknown) {
        if (pending.generation !== state.persistenceGeneration && generationSignal.aborted) {
            return { kind: 'done' };
        }
        if (pending.generation === state.persistenceGeneration) {
            state.pendingFullSnapshot = currentPending;
        }
        throw error;
    }

    if (commitMeta) {
        completePendingFullSnapshot(state, currentPending, commitMeta);
    }
    return { kind: 'done' };
}

async function flushPendingFullSnapshot({
    state,
    generation,
    attempt,
    allowDetached,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    generation: number;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
    callbacks: PersistFullSnapshotCallbacks;
}): Promise<FlushOutcome> {
    const pending = state.pendingFullSnapshot;
    if (!pending || pending.generation !== generation) {
        return { kind: 'done' };
    }

    if (!hasSameDocumentIds(pending.bundle, callbacks.getActiveDocIds())) {
        // An obsolete full bundle can contain a document removed since the
        // failed attempt. Supersede it before retrying so a crash cannot leave
        // the deleted document as the latest durable state.
        state.exportFrontiers.clear();
        state.pendingFullSnapshot = null;
        return { kind: 'done' };
    }

    return persistFullSnapshot({ state, pending, attempt, allowDetached, callbacks });
}

function areDocumentBundlesEqual(left: DocumentBundle, right: DocumentBundle): boolean {
    if (left.size !== right.size) {
        return false;
    }

    for (const [id, leftBytes] of left) {
        const rightBytes = right.get(id);
        if (!rightBytes || leftBytes.length !== rightBytes.length) {
            return false;
        }
        for (let index = 0; index < leftBytes.length; index++) {
            if (leftBytes[index] !== rightBytes[index]) {
                return false;
            }
        }
    }

    return true;
}

export const crdtFullSnapshotPersistence = Object.freeze({
    flushPending: flushPendingFullSnapshot,
    persist: persistFullSnapshot,
    areBundlesEqual: areDocumentBundlesEqual,
});
