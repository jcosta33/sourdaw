import { type DocId, type DocumentBundle } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import {
    loadPersistenceSnapshotFromIdb,
    type CrdtPersistenceSnapshot,
} from '../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import {
    EMPTY_PERSISTENCE_AUTHORITY,
    type CrdtPersistenceAuthority,
} from '../../repositories/crdtPersistence/persistenceAuthorityModel';
import { getPersistenceMembershipConflict } from '../getPersistenceMembershipConflict';
import { reconcileConflictUnreadableRecords } from '../reconcileConflictUnreadableRecords';

import { queueActiveDocuments } from './activeDocuments';
import { queueAuthority } from './authority';
import { persistenceState } from './state';

async function reconcileMigrationDurableBundle(
    generation: number,
    snapshot: CrdtPersistenceSnapshot | null,
    durableAuthority: CrdtPersistenceAuthority
): Promise<boolean> {
    const durableBundle = getMigrationDurableBundle(snapshot);
    if (!durableBundle) {
        return true;
    }
    const { readableBundle, applyUnreadableState } = reconcileConflictUnreadableRecords({
        state: persistenceState,
        localDocumentIds: queueActiveDocuments.getActiveDocIds(),
        conflict: {
            authority: durableAuthority,
            bundle: durableBundle,
            unreadableRecords: snapshot?.unreadableRecords,
            unreadableDocuments: snapshot?.unreadableDocuments,
        },
    });
    const membershipConflict = getPersistenceMembershipConflict(queueActiveDocuments.getActiveDocIds(), readableBundle);
    if (membershipConflict) {
        persistenceState.migrationMembershipConflict = membershipConflict;
        throw membershipConflict;
    }
    applyUnreadableState();
    if (readableBundle.size === 0) {
        return true;
    }
    await automergeRepository.mergeBundle(readableBundle, {
        shouldCommit: () => shouldCommitMigrationReconciliation(generation),
    });
    return shouldCommitMigrationReconciliation(generation);
}

async function reconcileMigrationPersistenceSnapshot(generation: number): Promise<void> {
    if (generation !== persistenceState.persistenceGeneration || !persistenceState.migrationReconciliationRequired) {
        return;
    }
    queueAuthority.assertNoPendingPersistenceConflicts();

    const snapshot = await loadPersistenceSnapshotFromIdb();
    if (generation !== persistenceState.persistenceGeneration) {
        return;
    }

    const durableAuthority = snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    queueAuthority.assertSameRootLineage(persistenceState.activeRootLineage, durableAuthority.rootLineage);
    if (!(await reconcileMigrationDurableBundle(generation, snapshot, durableAuthority))) {
        return;
    }
    queueAuthority.setCrdtPersistenceAuthority(durableAuthority);
}

function shouldCommitMigrationReconciliation(generation: number): boolean {
    return (
        generation === persistenceState.persistenceGeneration &&
        persistenceState.migrationReconciliationRequired &&
        persistenceState.migrationMembershipConflict === null &&
        persistenceState.rootLineageConflict === null
    );
}

function getMigrationDurableBundle(snapshot: CrdtPersistenceSnapshot | null): DocumentBundle | null {
    if (snapshot?.bundle) {
        return snapshot.bundle;
    }
    if (
        snapshot &&
        (snapshot.authority.epoch !== EMPTY_PERSISTENCE_AUTHORITY.epoch ||
            snapshot.authority.revision !== EMPTY_PERSISTENCE_AUTHORITY.revision)
    ) {
        return new Map<DocId, Uint8Array>();
    }
    return null;
}

export const migrationReconciliation = Object.freeze({
    reconcileSnapshot: reconcileMigrationPersistenceSnapshot,
});
