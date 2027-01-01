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

function isLeavingActiveBranch({
    branchId,
    activeBranchChanged,
    previousActiveBranchId,
    backupActiveBranchId,
    nextActiveBranchId,
}: {
    branchId: string;
    activeBranchChanged: boolean;
    previousActiveBranchId: string;
    backupActiveBranchId: string;
    nextActiveBranchId: string;
}): boolean {
    if (!activeBranchChanged || nextActiveBranchId === branchId) {
        return false;
    }
    return branchId === previousActiveBranchId || branchId === backupActiveBranchId;
}

function shouldIncludeNewBranch({
    prevBranch,
    nextBranch,
    nextActiveBranchId,
}: {
    prevBranch: BranchRecord | undefined;
    nextBranch: BranchRecord;
    nextActiveBranchId: string;
}): boolean {
    if (prevBranch === undefined || nextBranch.branchId === nextActiveBranchId) {
        return true;
    }
    return canonicalJson(prevBranch) !== canonicalJson(nextBranch);
}

function resolveNextActiveBranchId({
    activeBranchChanged,
    backupActiveBranchId,
    nextActiveBranchId,
    branches,
}: {
    activeBranchChanged: boolean;
    backupActiveBranchId: string;
    nextActiveBranchId: string;
    branches: readonly BranchRecord[];
}): string {
    if (activeBranchChanged) {
        return nextActiveBranchId;
    }
    if (branches.some((branch) => branch.branchId === backupActiveBranchId)) {
        return backupActiveBranchId;
    }
    return nextActiveBranchId;
}

/**
 * Reconcile an own-session backup with a local branch-state commit.
 *
 * Keeps local-only branches hidden by a peer projection, excludes untouched
 * inactive peer-projected branches, and carries forward every local creation,
 * modification, deletion, and active-branch change made by the session owner.
 */
function applyLocalCommitToSessionBackup({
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
            const leavingActiveBranch = isLeavingActiveBranch({
                branchId: branch.branchId,
                activeBranchChanged,
                previousActiveBranchId: previous.activeBranchId,
                backupActiveBranchId: backup.activeBranchId,
                nextActiveBranchId: next.activeBranchId,
            });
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
        if (shouldIncludeNewBranch({ prevBranch, nextBranch, nextActiveBranchId: next.activeBranchId })) {
            nextBackupBranches.push(nextBranch);
        }
    }

    const activeBranchId = resolveNextActiveBranchId({
        activeBranchChanged,
        backupActiveBranchId: backup.activeBranchId,
        nextActiveBranchId: next.activeBranchId,
        branches: nextBackupBranches,
    });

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
