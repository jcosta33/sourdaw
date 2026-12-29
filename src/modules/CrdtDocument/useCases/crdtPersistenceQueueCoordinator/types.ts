import { type DocId } from '../../models/CrdtDocumentTypes';
import { type CrdtPersistenceSnapshot } from '../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceDurableDisposition } from '../crdtPersistenceQueueTypes';
import { type LoadCrdtPersistenceOperationResult } from '../reconcileCrdtPersistenceLoadState';

export type RootLineageTransitionOperation = {
    type: 'root-lineage-transition';
    from: string;
    to: string;
};

export type CrdtPersistenceOperation = 'incremental' | 'compact' | RootLineageTransitionOperation;

export type AdoptInstalledSnapshotInput = {
    snapshot: CrdtPersistenceSnapshot;
    durableHeadsByDoc?: Map<DocId, string[]>;
};

export type LoadCrdtPersistenceOperation = (input: {
    shouldCommit: () => boolean;
    adoptInstalledSnapshot: (input: AdoptInstalledSnapshotInput) => void;
}) => Promise<LoadCrdtPersistenceOperationResult>;

export type CrdtPersistenceBarrierResult =
    | {
          status: 'settled';
          mode: 'ordinary';
          durable: Exclude<CrdtPersistenceDurableDisposition, { write: 'none' }>;
      }
    | {
          status: 'settled';
          mode: 'exact';
          expectedRootHeads: readonly string[];
          durable: Exclude<CrdtPersistenceDurableDisposition, { write: 'none' }>;
      }
    | { status: 'skipped'; reason: 'operation-declined'; durable: { write: 'none' } }
    | { status: 'superseded'; durable: CrdtPersistenceDurableDisposition }
    | { status: 'failed'; durable: CrdtPersistenceDurableDisposition; error: unknown };

export type CrdtPersistenceBarrierOperation = (input: {
    persistCurrentProject: (expectedRootHeads?: readonly string[]) => Promise<CrdtPersistenceBarrierResult>;
}) => Promise<void>;
