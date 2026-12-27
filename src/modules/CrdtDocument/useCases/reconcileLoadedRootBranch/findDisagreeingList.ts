import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStore, type BranchStoreState } from '../../stores/branchStore';

/** The list that disagrees with the stored lineage about the loaded root, or `null`. */
export function findDisagreeingList(rootLineage: string): BranchStoreState | null {
    const state = branchStore.value;
    if (!state || !automergeRepository.getDoc(DOC_PREFIX_ROOT) || state.activeBranchId === rootLineage) {
        return null;
    }
    return state;
}
