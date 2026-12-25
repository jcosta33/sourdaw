import { canonicalJson } from '#/utils/canonicalDigest';

import { type BranchRecord, type BranchStoreState } from '../stores/branchStore';

import { type BranchSessionRecord } from './branchStateEnvelopeStorage';

function indexByBranchId(branches: readonly BranchRecord[]): Map<string, BranchRecord> {
    return new Map(branches.map((branch) => [branch.branchId, branch]));
}

function resolveExistingBackupBranch({
    backupBranch,
    prevBranch,
    nextBranch,
    leavingActiveBranch,
}: {
    backupBranch: BranchRecord;
    prevBranch: BranchRecord | undefined;
    nextBranch: BranchRecord;
    leavingActiveBranch: boolean;
}): BranchRecord {
    if (prevBranch === undefined || canonicalJson(prevBranch) !== canonicalJson(nextBranch)) {
        return nextBranch;
    }

    // When a peer projection already moved the outgoing active branch off
    // `root` (for example Main already had `rootDocId: 'branch_main'` while
    // `backup` still recorded `'root'`), switching away preserves the durable
    // snapshot slot without changing `previous` -> `next`.
    if (leavingActiveBranch && nextBranch.rootDocId !== backupBranch.rootDocId) {
        return { ...backupBranch, rootDocId: nextBranch.rootDocId };
    }

    return backupBranch;
}

/**
 * Reconcile an own-session backup with a local branch-state commit.
 *
 * Keeps local-only branches hidden by a peer projection, excludes untouched
 * inactive peer-projected branches, and carries forward every local creation,
 * modification, deletion, and active-branch change made by the session owner.
 */
export function applyLocalCommitToSessionBackup({
    backup,
    previous,
    next,
}: {
    backup: BranchStoreState;
    previous: BranchStoreState;
    next: BranchStoreState;
}): BranchStoreState {
    const prevById = indexByBranchId(previous.branches);
    const nextById = indexByBranchId(next.branches);
    const backupById = indexByBranchId(backup.branches);
    const activeBranchChanged = next.activeBranchId !== previous.activeBranchId;

    const nextBackupBranches: BranchRecord[] = [];
    for (const branch of backup.branches) {
        const nextBranch = nextById.get(branch.branchId);
        if (nextBranch !== undefined) {
            const leavingActiveBranch =
                activeBranchChanged &&
                (branch.branchId === previous.activeBranchId || branch.branchId === backup.activeBranchId) &&
                next.activeBranchId !== branch.branchId;
            nextBackupBranches.push(
                resolveExistingBackupBranch({
                    backupBranch: branch,
                    prevBranch: prevById.get(branch.branchId),
                    nextBranch,
                    leavingActiveBranch,
                })
            );
            continue;
        }

        if (!prevById.has(branch.branchId)) {
            nextBackupBranches.push(branch);
        }
    }

    for (const nextBranch of next.branches) {
        if (backupById.has(nextBranch.branchId)) {
            continue;
        }
        const prevBranch = prevById.get(nextBranch.branchId);
        if (
            prevBranch === undefined ||
            nextBranch.branchId === next.activeBranchId ||
            canonicalJson(prevBranch) !== canonicalJson(nextBranch)
        ) {
            nextBackupBranches.push(nextBranch);
        }
    }

    let activeBranchId: string;
    if (activeBranchChanged) {
        activeBranchId = next.activeBranchId;
    } else if (nextBackupBranches.some((branch) => branch.branchId === backup.activeBranchId)) {
        activeBranchId = backup.activeBranchId;
    } else {
        activeBranchId = next.activeBranchId;
    }

    return {
        branches: nextBackupBranches,
        activeBranchId,
    };
}

/**
 * Return the updated session record for an own-session local commit, or `null`
 * when no session is active.
 */
export function reconcileSessionForLocalCommit({
    session,
    previous,
    next,
}: {
    session: BranchSessionRecord | null;
    previous: BranchStoreState;
    next: BranchStoreState;
}): BranchSessionRecord | null {
    if (session === null) {
        return null;
    }
    return {
        ...session,
        backup: applyLocalCommitToSessionBackup({
            backup: session.backup,
            previous,
            next,
        }),
    };
}
