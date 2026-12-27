import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { type BranchRecord } from '../../stores/branchStore';

/** The document holding a branch's own snapshot, never the live root slot. */
export function getBranchBackingDocId({ branchId, rootDocId }: BranchRecord): string {
    return rootDocId === DOC_PREFIX_ROOT ? `branch_${branchId}` : rootDocId;
}
