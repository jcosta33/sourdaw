import { REQUIRED_BASE_BRANCH } from './githubAppIdentity.ts';
import { PR_STATE } from './prContract.ts';
import { proveSupersession, type SupersessionReader } from './supersessionReceipt.ts';

import type { RemoteBranch } from './measurementRevisionHolders.ts';
import type { BranchPullRequest } from './pruneRemoteBranchesGithub.ts';

/** The reads that prove a closed-unmerged pull request was superseded, plus GitHub's retained final head. */
export type SupersessionEvidencePort = SupersessionReader & {
    retainedPullHead: (number: number) => string | undefined;
};

export type SupersededClaim = { pullRequest: number; replacement: number };

/**
 * A closed pull request leaves its commits nowhere else, so its branch is deletable only when all of
 * these hold, each as its own condition:
 *
 * - exactly one closed pull request on `main` heads the branch at its tip, and it carries the one
 *   author-bot supersession receipt naming a replacement merged into `main` (`proveSupersession`);
 * - GitHub's retained `refs/pull/<n>/head` still points at that tip, so the commits stay reachable
 *   for review after the branch is gone.
 *
 * Whatever cannot be read keeps the branch: a read that throws is reported as unproven and never
 * aborts the run. The compare-and-swap delete is the caller's, so a push after this read survives.
 */
export function supersededClaimFor(
    branch: RemoteBranch,
    pullRequests: BranchPullRequest[],
    evidence: SupersessionEvidencePort,
    log: (message: string) => void
): SupersededClaim | undefined {
    const closed = pullRequests.filter(
        (pullRequest) =>
            pullRequest.state === PR_STATE.CLOSED &&
            pullRequest.baseRefName === REQUIRED_BASE_BRANCH &&
            pullRequest.headRefOid === branch.tip
    );
    const [pullRequest] = closed;
    if (closed.length !== 1 || pullRequest === undefined) {
        return undefined;
    }
    const keep = (reason: string): undefined => {
        log(`kept ${branch.name}: supersession unproven (${reason})`);
        return undefined;
    };
    try {
        const proof = proveSupersession(pullRequest.number, evidence);
        if (typeof proof === 'string') {
            return keep(proof);
        }
        const retained = evidence.retainedPullHead(pullRequest.number);
        if (retained !== branch.tip) {
            return keep(`retained head of #${pullRequest.number} is ${retained ?? 'missing'}, not the branch tip`);
        }
        return { pullRequest: pullRequest.number, replacement: proof.number };
    } catch (error) {
        return keep(error instanceof Error ? error.message : String(error));
    }
}

export function supersededPlanLine(branch: RemoteBranch, claim: SupersededClaim): string {
    return `superseded ${branch.name} ${branch.tip.slice(0, 9)} #${claim.pullRequest} by #${claim.replacement}`;
}

export function supersededDeletedLine(branch: RemoteBranch, claim: SupersededClaim): string {
    return `deleted ${branch.name} (${branch.tip.slice(0, 9)}, #${claim.pullRequest} superseded by #${claim.replacement})`;
}
