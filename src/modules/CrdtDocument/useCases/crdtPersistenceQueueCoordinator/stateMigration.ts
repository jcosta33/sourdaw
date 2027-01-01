import { type DocId } from '../../models/CrdtDocumentTypes';
import { DEFAULT_CRDT_ROOT_LINEAGE } from '../../models/CrdtRootLineage';
import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { unreadableQueueState } from '../unreadableQueueState';

import { queueAttempts } from './attempts';
import { incrementalPersistence } from './incrementalPersistence';
import { migrationReconciliation } from './migrationReconciliation';
import { CRDT_PERSISTENCE_QUEUE_STATE_VERSION, persistenceState } from './state';

function getPreviousOperationTail(state: unknown): Promise<void> {
    if (typeof state !== 'object' || state === null || !('operationTail' in state)) {
        return Promise.resolve();
    }

    const operationTail = state.operationTail;
    if (!isPromiseLike(operationTail)) {
        return Promise.resolve();
    }

    return Promise.resolve(operationTail).then(
        () => undefined,
        () => undefined
    );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    if (typeof value !== 'object' || value === null || !('then' in value)) {
        return false;
    }
    return typeof value.then === 'function';
}

function getPreviousCount(value: unknown): number {
    if (typeof value === 'number') {
        return value;
    }
    return 0;
}

if (persistenceState.version !== CRDT_PERSISTENCE_QUEUE_STATE_VERSION) {
    const previousOperationTail = getPreviousOperationTail(persistenceState);
    const previousGeneration = getPreviousCount(persistenceState.persistenceGeneration);
    const previousReplacementCount = getPreviousCount(persistenceState.replacementCount);
    persistenceState.version = CRDT_PERSISTENCE_QUEUE_STATE_VERSION;
    persistenceState.persistenceGeneration = previousGeneration + 1;
    // A reload replaces no project: the count carries over unchanged so a
    // transition spanning the migration still sees its own project.
    persistenceState.replacementCount = previousReplacementCount;
    persistenceState.persistenceAbortController = new AbortController();
    persistenceState.pendingChunks = [];
    persistenceState.pendingFullSnapshot = null;
    persistenceState.exportFrontiers = new Map();
    persistenceState.persistedBaseDocIds = new Set<DocId>([DOC_PREFIX_ROOT]);
    unreadableQueueState.reset(persistenceState);
    persistenceState.authority = null;
    persistenceState.activeRootLineage = DEFAULT_CRDT_ROOT_LINEAGE;
    persistenceState.nextRootLineage = null;
    persistenceState.rootLineageTransitionFrom = null;
    persistenceState.pendingRelabelFrom = null;
    persistenceState.detachedTarget = null;
    persistenceState.rootLineageConflict = null;
    persistenceState.replacementEpoch = null;
    persistenceState.lastCommittedSave = null;
    persistenceState.migrationReconciliationRequired = true;
    persistenceState.migrationMembershipConflict = null;

    const migrationGeneration = persistenceState.persistenceGeneration;
    const migrationRecovery = previousOperationTail.then(async () => {
        await migrationReconciliation.reconcileSnapshot(migrationGeneration);
        return incrementalPersistence.compactCrdtProject({
            generation: migrationGeneration,
            settlePendingWrites: true,
            attempt: queueAttempts.createPersistenceAttempt(),
            allowDetached: true,
        });
    });
    // Keep the tail usable after recovery failure. Snapshot reconciliation
    // remains required, while a failed full write retains its captured bytes.
    persistenceState.operationTail = migrationRecovery.then(
        () => undefined,
        () => undefined
    );
}

// Version-seven queue bytes and its in-flight tail remain valid. Older captures
// have no trustworthy frontier metadata, so their first capture is conservative.
if (!(persistenceState.exportFrontiers instanceof Map)) {
    persistenceState.exportFrontiers = new Map();
}
if (!Reflect.has(persistenceState, 'pendingRelabelFrom')) {
    persistenceState.pendingRelabelFrom = null;
}
if (!Reflect.has(persistenceState, 'detachedTarget')) {
    persistenceState.detachedTarget = null;
}
unreadableQueueState.ensureInitialized(persistenceState);
