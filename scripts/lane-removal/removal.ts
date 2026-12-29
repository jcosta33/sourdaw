import { basename } from 'node:path';

import { AUTHOR_LOCK_REASON } from '../githubAppIdentity.ts';
import { LaneSafetyRefusal, type LaneIdentity } from '../laneOperationProbe.ts';
import {
    retryOwnedRemainder,
    sanitizeFailureReason,
    type PreRemovalOwnership,
} from '../laneRemovalOwnership.ts';

import { type LaneRemovalPort, type Worktree, fail, refuse } from './contracts.ts';
import {
    assertExpectedIdentity,
    assertLocalRemovalState,
    identifyLane,
    restoreAuthorLock,
    type LocatedLane,
} from './identity.ts';
import {
    validateBranchPullRequestOwnership,
    validateDetachedReviewPullRequestOwnership,
    validateOwnership,
} from './ownership.ts';
import { canonicalPath, matchingWorktrees } from './targets.ts';

function retryOwnedRemainderLane(
    target: string,
    port: LaneRemovalPort,
    repository: string,
    worktrees: Worktree[],
    expected: LaneIdentity | undefined
): boolean {
    const ownership = port.ownership;
    if (ownership === undefined || matchingWorktrees(target, worktrees).length !== 0) {
        return false;
    }
    const root = worktrees[0] ?? fail('repository has no worktree state');
    retryOwnedRemainder({
        target,
        canonicalRoot: canonicalPath(root.path),
        canonicalTarget: canonicalPath(target),
        repository,
        worktrees,
        ownership,
        currentDirectory: () => canonicalPath(port.currentDirectory()),
        active: (path) => port.active(path),
        hasRegisteredMatch: () => matchingWorktrees(target, port.worktrees()).length > 0,
        clearGuardFailure: (laneName) => port.clearGuardFailure(laneName),
        expected,
        validateBranchOwnership: (branch, head, repo) => validateBranchPullRequestOwnership(branch, head, repo, port),
        validateDetachedReviewOwnership: (path, head, repo) =>
            validateDetachedReviewPullRequestOwnership(path, head, repo, port),
    });
    return true;
}

function capturePreRemovalOwnership(
    target: string,
    lane: LocatedLane,
    repository: string,
    port: LaneRemovalPort,
    authorLocked: boolean
): PreRemovalOwnership | undefined {
    if (
        (authorLocked && !lane.detached && lane.branch !== undefined) ||
        (lane.detached && lane.branch === undefined)
    ) {
        return port.ownership?.capture(target, lane, repository);
    }
    return undefined;
}

function preserveFailedRemoval(
    preRemoval: PreRemovalOwnership | undefined,
    error: unknown,
    port: LaneRemovalPort,
    target: string
): void {
    if (preRemoval === undefined || matchingWorktrees(target, port.worktrees()).length > 0) {
        return;
    }
    try {
        port.ownership?.preserve(preRemoval, error);
    } catch (preserveError) {
        if (error instanceof LaneSafetyRefusal) {
            process.stderr.write(`failed to preserve remainder ownership: ${sanitizeFailureReason(preserveError)}\n`);
            return;
        }
        throw new Error(
            `${sanitizeFailureReason(error)} (ownership preservation failed: ${sanitizeFailureReason(preserveError)})`,
            { cause: preserveError }
        );
    }
}

export function removeLane(target: string, port: LaneRemovalPort, expected?: LaneIdentity): void {
    port.fetch();
    const repository = port.repository();
    const worktrees = port.worktrees();
    if (retryOwnedRemainderLane(target, port, repository, worktrees, expected)) {
        return;
    }
    const lane = identifyLane(target, port);
    assertExpectedIdentity(expected, lane, port);
    const laneName = lane.customLane?.id ?? basename(target);
    const authorLocked = lane.locked && lane.lockReason === AUTHOR_LOCK_REASON;
    if (!authorLocked) {
        port.lock(target);
    }
    let releaseOnFailure = !authorLocked;
    try {
        const initial = validateOwnership(target, lane, repository, port);
        const final = validateOwnership(target, lane, repository, port);
        if (JSON.stringify(initial) !== JSON.stringify(final)) {
            refuse('worktree authority changed during removal');
        }
        assertLocalRemovalState(target, lane, port);
        assertExpectedIdentity(expected, lane, port);
        const preRemoval = capturePreRemovalOwnership(target, lane, repository, port, authorLocked);
        port.unlock(target);
        releaseOnFailure = false;
        let removeAttempted = false;
        try {
            // Native, deliberately without --force: Git remains the last dirt/submodule gate.
            assertLocalRemovalState(target, lane, port);
            assertExpectedIdentity(expected, lane, port);
            removeAttempted = true;
            port.remove(target);
        } catch (error) {
            const relocked = authorLocked ? restoreAuthorLock(target, lane, port, expected) : false;
            preserveFailedRemoval(removeAttempted && !relocked ? preRemoval : undefined, error, port, target);
            throw error;
        }
        port.ownership?.clear(target);
        port.clearGuardFailure(laneName);
    } finally {
        if (releaseOnFailure) {
            port.unlock(target);
        }
    }
}
