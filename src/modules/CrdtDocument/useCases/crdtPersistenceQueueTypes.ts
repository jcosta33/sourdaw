import { type CrdtPersistenceMembershipConflictError } from '../errors/CrdtPersistenceMembershipConflictError';
import { type CrdtPersistenceRootLineageConflictError } from '../errors/CrdtPersistenceRootLineageConflictError';
import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { type UnreadableStoredDocument, type UnreadableStoredRecordMap } from '../models/UnreadableStoredDocument';
import { type CrdtPersistenceSnapshot } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';

import { type DetachedRootTarget } from './saveDetachedBranchRoot';

export type PendingIncrementalChunk = {
    generation: number;
    id: DocId;
    chunk: Uint8Array;
    inFlight: boolean;
};

export type PendingFullSnapshot = {
    generation: number;
    bundle: DocumentBundle;
    /** Absent on compatible HMR snapshots captured before explicit export frontiers. */
    headsByDoc?: Map<DocId, string[]>;
};

export type CrdtPersistenceQueueState = {
    version: number;
    persistenceGeneration: number;
    /**
     * How many times the live project has been replaced by another one.
     *
     * Separate from the generation, which a load, a lineage transition or an
     * HMR migration also bumps: a caller that has to tell "my project is gone"
     * from "my queue moved on" can only read this.
     */
    replacementCount: number;
    persistenceAbortController: AbortController;
    operationTail: Promise<void>;
    pendingChunks: PendingIncrementalChunk[];
    pendingFullSnapshot: PendingFullSnapshot | null;
    /** Progress of bytes retained by this queue, independent of native document handles and durable commit. */
    exportFrontiers: Map<DocId, string[]>;
    persistedBaseDocIds: Set<DocId>;
    preservedUnreadableRecords: UnreadableStoredRecordMap;
    unreadableStoredDocuments: readonly UnreadableStoredDocument[];
    persistedPreservedRecordKeys: Set<string>;
    pendingDeletedUnreadableDocIds: Set<DocId>;
    authority: CrdtPersistenceAuthority | null;
    activeRootLineage: string;
    nextRootLineage: string | null;
    rootLineageTransitionFrom: string | null;
    pendingRelabelFrom: string | null;
    detachedTarget: DetachedRootTarget | null;
    rootLineageConflict: CrdtPersistenceRootLineageConflictError | null;
    replacementEpoch: string | null;
    /**
     * The authority the last committed save wrote, with the generation it
     * belonged to. A project replacement has to know the exact authority its
     * own bundle reached storage with, and the generation is what keeps a
     * commit from a superseded generation out of that answer.
     */
    lastCommittedSave: { generation: number; authority: CrdtPersistenceAuthority } | null;
    migrationReconciliationRequired: boolean;
    migrationMembershipConflict: CrdtPersistenceMembershipConflictError | null;
};

export type CrdtPersistenceDurableDisposition =
    | { write: 'none' }
    | { write: 'noop'; authority: CrdtPersistenceAuthority }
    | { write: 'committed'; authority: CrdtPersistenceAuthority };

export type PersistenceAttempt = {
    durable: CrdtPersistenceDurableDisposition;
};

export type AuthorityCheckResult =
    | { kind: 'ready'; authority: CrdtPersistenceAuthority }
    | { kind: 'detached'; snapshot: CrdtPersistenceSnapshot | null }
    | { kind: 'superseded' };

export type PersistStepOptions = {
    generation: number;
    settlePendingWrites: boolean;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
};

export type FlushOutcome = { kind: 'done' } | { kind: 'detached'; snapshot: CrdtPersistenceSnapshot };
