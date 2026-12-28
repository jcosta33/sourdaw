import { createDocumentMutations } from './documentMutations';
import { createDocumentQueries } from './documentQueries';
import { createLoadMerge } from './loadMerge';
import { createPersistenceCapture } from './persistenceCapture';
import { createProspectiveMutations } from './prospectiveMutation';
import { repositoryState } from './repositoryState';
import { snapshotTransactions } from './snapshotTransactions';

export function createAutomergeRepository() {
    const state = repositoryState.createRepositoryState();
    const queries = createDocumentQueries(state);
    const snapshots = snapshotTransactions.createSnapshotTransactions(state);
    const prospective = createProspectiveMutations(state, {
        captureBeforeMutation: snapshots.captureBeforeMutation,
        isMutationBlockedBySnapshotTransaction: snapshots.publicOperations.isMutationBlockedBySnapshotTransaction,
        readActiveTransaction: snapshots.readActiveTransaction,
    });
    const persistence = createPersistenceCapture(state);
    const load = createLoadMerge(state, {
        saveAll: persistence.publicOperations.saveAll,
        captureWorkerShadowHeads: persistence.captureWorkerShadowHeads,
    });
    const mutations = createDocumentMutations(
        state,
        { captureBeforeMutation: snapshots.captureBeforeMutation },
        prospective
    );
    const publicOperations = {
        ...queries,
        ...mutations.publicOperations,
        ...snapshots.publicOperations,
        ...persistence.publicOperations,
        ...load,
    };
    return {
        publicOperations,
        changeDocument: mutations.changeDocument,
        cloneMutation: prospective.cloneMutation,
    };
}
