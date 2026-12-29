import { loadPersistenceSnapshotFromIdb } from '../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { EMPTY_PERSISTENCE_AUTHORITY } from '../../repositories/crdtPersistence/persistenceAuthorityModel';
import { type AuthorityCheckResult } from '../crdtPersistenceQueueTypes';

import { queueAuthority } from './authority';
import { migrationReconciliation } from './migrationReconciliation';
import { persistenceState } from './state';

async function ensureAuthorityOrDetached(generation: number, allowDetached: boolean): Promise<AuthorityCheckResult> {
    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'superseded' };
    }
    queueAuthority.assertNoPendingPersistenceConflicts();
    if (persistenceState.migrationReconciliationRequired) {
        await migrationReconciliation.reconcileSnapshot(generation);
    }
    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'superseded' };
    }
    if (persistenceState.authority) {
        return { kind: 'ready', authority: persistenceState.authority };
    }

    const snapshot = await loadPersistenceSnapshotFromIdb();
    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'superseded' };
    }

    const durableAuthority = snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    if (
        persistenceState.replacementEpoch === null &&
        queueAuthority.isForeignDurableLineage(durableAuthority.rootLineage)
    ) {
        if (persistenceState.rootLineageTransitionFrom !== null || !allowDetached) {
            throw queueAuthority.poisonRootLineageConflict(
                persistenceState.activeRootLineage,
                durableAuthority.rootLineage
            );
        }
        return { kind: 'detached', snapshot };
    }
    persistenceState.authority = durableAuthority;
    return { kind: 'ready', authority: durableAuthority };
}

export const queueAuthorityResolution = Object.freeze({
    ensureAuthorityOrDetached,
});
