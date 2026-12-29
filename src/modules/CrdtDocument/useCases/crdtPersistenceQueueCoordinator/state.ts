import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

import { type DocId } from '../../models/CrdtDocumentTypes';
import { DEFAULT_CRDT_ROOT_LINEAGE } from '../../models/CrdtRootLineage';
import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { type CrdtPersistenceQueueState } from '../crdtPersistenceQueueTypes';

const CRDT_PERSISTENCE_QUEUE_STATE_KEY = 'crdtDocument.persistenceQueue';
export const CRDT_PERSISTENCE_QUEUE_STATE_VERSION = 7;

function createInitialPersistenceQueueState(): CrdtPersistenceQueueState {
    return {
        version: CRDT_PERSISTENCE_QUEUE_STATE_VERSION,
        persistenceGeneration: 0,
        replacementCount: 0,
        persistenceAbortController: new AbortController(),
        operationTail: Promise.resolve(),
        pendingChunks: [],
        pendingFullSnapshot: null,
        exportFrontiers: new Map(),
        persistedBaseDocIds: new Set<DocId>([DOC_PREFIX_ROOT]),
        preservedUnreadableRecords: new Map(),
        unreadableStoredDocuments: [],
        persistedPreservedRecordKeys: new Set(),
        pendingDeletedUnreadableDocIds: new Set(),
        authority: null,
        activeRootLineage: DEFAULT_CRDT_ROOT_LINEAGE,
        nextRootLineage: null,
        rootLineageTransitionFrom: null,
        pendingRelabelFrom: null,
        detachedTarget: null,
        rootLineageConflict: null,
        replacementEpoch: null,
        lastCommittedSave: null,
        migrationReconciliationRequired: false,
        migrationMembershipConflict: null,
    };
}

export const persistenceState = createHmrPersistentState<CrdtPersistenceQueueState>(
    CRDT_PERSISTENCE_QUEUE_STATE_KEY,
    createInitialPersistenceQueueState
);
