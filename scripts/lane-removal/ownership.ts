import { basename } from 'node:path';

import { REQUIRED_BASE_BRANCH } from '../githubAppIdentity.ts';
import { PR_STATE } from '../prContract.ts';
import { mergedTimestamp, proveSupersession } from '../supersessionReceipt.ts';

import { type LaneRemovalPort, type Worktree, refuse } from './contracts.ts';
import { disposableIgnored } from './disposable.ts';
import { isExpectedReviewLanePath, matchingWorktrees, parseReviewLanePrNumber } from './targets.ts';

export type OwnershipSnapshot = {
    head: string;
    branch: string | null;
    ignored: string[];
    pullRequest: number;
    landedAt: string;
    supersededBy?: number;
    remoteHead?: string;
};

function assertMainMergeBase(number: number, baseRefName: string | null): void {
    if (baseRefName !== REQUIRED_BASE_BRANCH) {
        refuse(`PR #${number} is not proven merged into ${REQUIRED_BASE_BRANCH}`);
    }
}

/**
 * A lane is spent once the work it holds is on `main`. Merging is the ordinary way there; being
 * superseded is the other one, and supersession closes the old pull request unmerged, so state
 * alone cannot tell that lane from an abandoned one — and removing an abandoned lane discards
 * unmerged work.
 *
 * The receipt is what separates them. Supersession posts exactly one author-bot comment naming
 * the replacement before it closes anything. This function does not itself establish that
 * invariant — that guarantee lives with the operation that posts the receipt, which refuses to
 * post one onto a pull request already carrying a non-matching author-bot comment. What this
 * function does independently is count only the author-bot comments that actually parse as a
 * receipt, so a closed pull request carrying exactly one parsed receipt is trusted, and one
 * carrying zero or more than one — whether from unrelated author-bot chatter or genuinely
 * conflicting receipts — is refused. Reading the receipt back is not enough on its own: it says
 * where the work went, not that it arrived, so the named replacement must itself be merged before
 * this lane counts as spent.
 *
 * What this checks beyond the receipt is that a head-bound receipt matches the pull request's
 * current head, that the pull request was closed once at or after the receipt by the author App,
 * that it was not reopened at or after the receipt was posted, and that the receipt's time is
 * readable. Historical unbound receipts remain accepted under the same close, no-reopen, and
 * merged-replacement checks.
 */
function supersededReplacement(
    number: number,
    head: string,
    port: LaneRemovalPort
): { number: number; mergedAt: string } {
    const proof = proveSupersession(number, head, port);
    if (typeof proof === 'string') {
        refuse(proof);
    }
    return proof;
}

export function validateBranchPullRequestOwnership(
    branch: string,
    head: string,
    repository: string,
    port: LaneRemovalPort
) {
    const branchPullRequests = port.pullRequests(branch);
    let pullRequests = branchPullRequests;
    if (branchPullRequests.length > 1) {
        pullRequests = branchPullRequests.filter((candidate) => candidate.headRefOid === head);
    }
    if (pullRequests.length !== 1) {
        refuse(`branch ${branch} does not identify one pull request at head ${head}`);
    }
    const [pullRequest] = pullRequests;
    if (pullRequest === undefined) {
        refuse(`branch ${branch} has no pull request`);
    }
    if (pullRequest.headRepository?.toLowerCase() !== repository.toLowerCase()) {
        refuse(`PR #${pullRequest.number} is foreign`);
    }
    const mergedAt = mergedTimestamp(pullRequest.mergedAt);
    const merged = pullRequest.state === PR_STATE.MERGED && mergedAt !== null;
    // Closed drafts stay admissible through the supersession receipt path below.
    if (!merged && pullRequest.state !== PR_STATE.CLOSED) {
        refuse(`PR #${pullRequest.number} is still active`);
    }
    if (merged) {
        assertMainMergeBase(pullRequest.number, pullRequest.baseRefName);
    }
    const replacement = merged ? undefined : supersededReplacement(pullRequest.number, pullRequest.headRefOid, port);
    const landedAt = replacement?.mergedAt ?? mergedAt;
    if (landedAt === null) {
        refuse(`PR #${pullRequest.number} merge completion is unproven`);
    }
    const remoteHead = port.remoteHead(branch);
    if (
        pullRequest.headRefName !== branch ||
        pullRequest.headRefOid !== head ||
        (remoteHead !== undefined && remoteHead !== head)
    ) {
        refuse(`branch ${branch} head ownership is unproven`);
    }
    return { pullRequest: pullRequest.number, landedAt, supersededBy: replacement?.number, remoteHead };
}

export function validateDetachedReviewPullRequestOwnership(
    target: string,
    head: string,
    repository: string,
    port: LaneRemovalPort
): { pullRequest: number; landedAt: string } {
    const queryPullRequests = port.commitPullRequests ?? port.pullRequests;
    let candidates = queryPullRequests(head).filter((pr) => pr.headRefOid === head);
    if (candidates.length === 0) {
        refuse('detached review lane head ownership is unproven');
    }
    const lanePr = parseReviewLanePrNumber(basename(target));
    if (lanePr !== undefined) {
        candidates = candidates.filter((pr) => pr.number === lanePr);
        if (candidates.length === 0) {
            refuse(`PR head ${head} does not match lane PR #${lanePr}`);
        }
    }
    if (candidates.length !== 1) {
        refuse(`detached review lane head ${head} does not identify one pull request`);
    }
    const [pullRequest] = candidates;
    if (pullRequest === undefined) {
        refuse(`detached review lane head ${head} does not identify one pull request`);
    }
    if (pullRequest.headRepository?.toLowerCase() !== repository.toLowerCase()) {
        refuse(`PR #${pullRequest.number} is foreign`);
    }
    const mergedAt = mergedTimestamp(pullRequest.mergedAt);
    const merged = pullRequest.state === PR_STATE.MERGED && mergedAt !== null;
    if (!merged) {
        refuse(
            pullRequest.state === PR_STATE.OPEN
                ? `PR #${pullRequest.number} is still active`
                : `PR #${pullRequest.number} is not merged`
        );
    }
    assertMainMergeBase(pullRequest.number, pullRequest.baseRefName);
    return { pullRequest: pullRequest.number, landedAt: mergedAt };
}

function matchingRemovalWorktree(matches: Worktree[], expected: Worktree): Worktree | undefined {
    const [current] = matches;
    if (
        matches.length !== 1 ||
        current === undefined ||
        current.path !== expected.path ||
        current.head !== expected.head ||
        current.branch !== expected.branch ||
        current.bare ||
        current.detached !== expected.detached ||
        current.prunable ||
        !current.locked
    ) {
        return undefined;
    }
    return current;
}

export function validateOwnership(
    target: string,
    expected: Worktree,
    repository: string,
    port: LaneRemovalPort
): OwnershipSnapshot {
    const current = matchingRemovalWorktree(matchingWorktrees(target, port.worktrees()), expected);
    if (current === undefined) {
        refuse('worktree identity changed during removal');
    }
    if (port.dirty(target, expected.head)) {
        refuse('worktree is dirty');
    }
    if (port.active(target)) {
        refuse('worktree is active in another process');
    }
    const ignored = port.ignored(target);
    const unsafeIgnored = ignored.filter((path) => !disposableIgnored(path));
    if (unsafeIgnored.length > 0) {
        refuse(`worktree contains ignored data: ${unsafeIgnored.slice(0, 3).join(', ')}`);
    }
    const operation = port.operation(target);
    if (operation !== undefined) {
        refuse(`worktree has an active ${operation}`);
    }

    if (expected.detached) {
        const root = port.worktrees()[0];
        if (root === undefined || !isExpectedReviewLanePath(target, root.path)) {
            refuse('worktree ownership is unknown');
        }
        const proof = validateDetachedReviewPullRequestOwnership(target, expected.head, repository, port);
        if (port.dirty(target, expected.head) || port.active(target)) {
            refuse('worktree changed during removal');
        }
        return { head: current.head, branch: null, ignored: [...ignored].sort(), ...proof };
    }

    const branch = expected.branch;
    if (branch === undefined) {
        refuse('worktree ownership is unknown');
    }
    const proof = validateBranchPullRequestOwnership(branch, expected.head, repository, port);
    if (port.dirty(target, expected.head) || port.active(target)) {
        refuse('worktree changed during removal');
    }
    return { head: current.head, branch, ignored: [...ignored].sort(), ...proof };
}
