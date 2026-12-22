import { drumPreviewBranchNote } from '../models/drumPreviewBranchNote';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { branchStore, type BranchRecord } from '../stores/branchStore';

type BranchesLostOnReplacement = {
    openBranchName: string;
    lost: { branchId: string; name: string }[];
};

/**
 * The branches a project replacement would delete: every one but the open one.
 * Stored branches belong to the one open project, so none of them outlives it.
 */
export function getBranchesLostOnReplacement(): BranchesLostOnReplacement {
    const visible = branchStore.value;
    if (!visible) {
        return { openBranchName: '', lost: [] };
    }

    // A collaboration session shows its own list; the user's pre-session list
    // comes back on leaving, and a replacement leaves first.
    const backup = branchStateAuthority.readOwnSessionBackup();
    const listed = new Map<string, BranchRecord>();
    for (const branch of visible.branches.concat(backup?.branches ?? [])) {
        if (!listed.has(branch.branchId)) {
            listed.set(branch.branchId, branch);
        }
    }

    const openBranchName = listed.get(visible.activeBranchId)?.name ?? '';
    const lost = Array.from(listed.values())
        .filter(({ branchId, note }) => {
            return branchId !== visible.activeBranchId && !drumPreviewBranchNote.marksPreview(note);
        })
        .map(({ branchId, name }) => ({ branchId, name }));

    return { openBranchName, lost };
}
