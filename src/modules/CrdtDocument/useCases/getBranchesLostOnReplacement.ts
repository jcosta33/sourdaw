import { drumPreviewBranchNote } from '../models/drumPreviewBranchNote';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { branchStore, type BranchRecord } from '../stores/branchStore';

type BranchesLostOnReplacement = {
    lost: { branchId: string; name: string }[];
};

/**
 * The branches a project replacement would delete: every one but the open one.
 * Stored branches belong to the one open project, so none of them outlives it.
 */
export function getBranchesLostOnReplacement(): BranchesLostOnReplacement {
    const visible = branchStore.value;
    if (!visible) {
        return { lost: [] };
    }

    // A collaboration session shows its own list. A replacement leaves it first,
    // which puts the user's pre-session list and its open branch back.
    const backup = branchStateAuthority.readOwnSessionBackup();
    const restoredIds = new Set(backup?.branches.map(({ branchId }) => branchId));
    const sessionOnly = visible.branches.filter(({ branchId }) => {
        return !restoredIds.has(branchId) && branchId !== visible.activeBranchId;
    });
    const restored: BranchRecord[] =
        backup?.branches.filter(({ branchId }) => branchId !== backup.activeBranchId) ?? [];

    const lost = sessionOnly
        .concat(restored)
        .filter(({ note }) => !drumPreviewBranchNote.marksPreview(note))
        .map(({ branchId, name }) => ({ branchId, name }));

    return { lost };
}
