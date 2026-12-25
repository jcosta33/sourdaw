import { REQUIRED_BASE_BRANCH } from './githubAppIdentity.ts';
import { isDeletableClass, type BranchClass, type RemoteBranch } from './measurementRevisionHolders.ts';
import { fail, PR_STATE } from './prContract.ts';
import { proveSupersession, type SupersessionReader } from './supersessionReceipt.ts';

import type { BranchPullRequest, PullRequestListing } from './pruneRemoteBranchesGithub.ts';

/** The reads that prove a closed-unmerged pull request was superseded, plus GitHub's retained final head. */
export type SupersessionEvidencePort = SupersessionReader & {
    retainedPullHead: (number: number) => string | undefined;
};

export type SupersededClaim = { pullRequest: number; replacement: number };

export type SupersessionAssessment =
    | { kind: 'not-applicable' }
    | { kind: 'unproven' }
    | { kind: 'unreadable' }
    | { kind: 'superseded'; claim: SupersededClaim };

/**
 * A closed pull request leaves its commits nowhere else, so its branch is deletable only when all of
 * these hold, each as its own condition:
 *
 * - exactly one closed pull request on `main` heads the branch at its tip, and it carries the one
 *   author-bot supersession receipt naming a replacement merged into `main` (`proveSupersession`);
 * - GitHub's retained `refs/pull/<n>/head` still points at that tip, so the commits stay reachable
 *   for review after the branch is gone.
 *
 * Whatever cannot be read keeps the branch: a read that throws is reported as unproven with kind
 * `unreadable` and never aborts the run. Callers guarding shared measurement revisions must not
 * treat an `unreadable` branch as surviving. The compare-and-swap delete is the caller's, so a push
 * after this read survives.
 */
export function assessSupersession(
    branch: RemoteBranch,
    pullRequests: BranchPullRequest[],
    evidence: SupersessionEvidencePort,
    log: (message: string) => void
): SupersessionAssessment {
    const closed = pullRequests.filter(
        (pullRequest) =>
            pullRequest.state === PR_STATE.CLOSED &&
            pullRequest.baseRefName === REQUIRED_BASE_BRANCH &&
            pullRequest.headRefOid === branch.tip
    );
    const [pullRequest] = closed;
    if (closed.length !== 1 || pullRequest === undefined) {
        return { kind: 'not-applicable' };
    }
    const keep = (reason: string, kind: 'unproven' | 'unreadable'): SupersessionAssessment => {
        log(`kept ${branch.name}: supersession unproven (${reason})`);
        return { kind };
    };
    try {
        const proof = proveSupersession(pullRequest.number, pullRequest.headRefOid, evidence);
        if (typeof proof === 'string') {
            return keep(proof, 'unproven');
        }
        const retained = evidence.retainedPullHead(pullRequest.number);
        if (retained !== branch.tip) {
            return keep(
                `retained head of #${pullRequest.number} is ${retained ?? 'missing'}, not the branch tip`,
                'unproven'
            );
        }
        return { kind: 'superseded', claim: { pullRequest: pullRequest.number, replacement: proof.number } };
    } catch (error) {
        return keep(error instanceof Error ? error.message : String(error), 'unreadable');
    }
}

export function supersededClaimFor(
    branch: RemoteBranch,
    pullRequests: BranchPullRequest[],
    evidence: SupersessionEvidencePort,
    log: (message: string) => void
): SupersededClaim | undefined {
    const assessment = assessSupersession(branch, pullRequests, evidence, log);
    return assessment.kind === 'superseded' ? assessment.claim : undefined;
}

export function supersededPlanLine(branch: RemoteBranch, claim: SupersededClaim): string {
    return `superseded ${branch.name} ${branch.tip.slice(0, 9)} #${claim.pullRequest} by #${claim.replacement}`;
}

export function supersededDeletedLine(branch: RemoteBranch, claim: SupersededClaim): string {
    return `deleted ${branch.name} (${branch.tip.slice(0, 9)}, #${claim.pullRequest} superseded by #${claim.replacement})`;
}

export function hasProvenOpenBaseDependent(listing: PullRequestListing): boolean {
    return listing.complete && listing.pullRequests.some((pullRequest) => pullRequest.state === PR_STATE.OPEN);
}

export function dependentBlockReason(listing: PullRequestListing): string | undefined {
    if (!listing.complete) {
        return 'base-dependent pull requests not fully listed';
    }
    const dependent = listing.pullRequests.find((pullRequest) => pullRequest.state === PR_STATE.OPEN);
    return dependent === undefined ? undefined : `open base-dependent pull request #${dependent.number}`;
}

function requiredListing(listings: Map<string, PullRequestListing>, name: string): PullRequestListing {
    const listing = listings.get(name);
    if (listing === undefined) {
        fail(`missing pull-request listing for ${name}`);
    }
    return listing;
}

/**
 * Blocks deletable branches with open or incomplete base-dependent listings while returning the
 * survival classes used by the measurement-revision guard. Only a proven open dependent makes a
 * branch count as surviving for another holder.
 */
export function applyBaseDependentGuard(
    branches: RemoteBranch[],
    classes: Map<string, BranchClass>,
    dependents: Map<string, PullRequestListing>,
    log: (message: string) => void
): Map<string, BranchClass> {
    const survivalClasses = new Map(classes);
    for (const branch of branches) {
        if (!isDeletableClass(classes.get(branch.name))) {
            continue;
        }
        const listing = requiredListing(dependents, branch.name);
        const reason = dependentBlockReason(listing);
        if (reason !== undefined) {
            classes.set(branch.name, 'open');
            if (hasProvenOpenBaseDependent(listing)) {
                survivalClasses.set(branch.name, 'open');
            }
            log(`kept ${branch.name}: ${reason}`);
        }
    }
    return survivalClasses;
}

export function createHolderClassResolver(input: {
    survivalClasses: Map<string, BranchClass>;
    unreadableSupersession: Set<string>;
    isSelected: (name: string) => boolean;
    prMap: Map<string, PullRequestListing>;
    dependents: Map<string, PullRequestListing>;
    evidence: SupersessionEvidencePort;
    log: (message: string) => void;
}): (holder: RemoteBranch) => BranchClass | undefined {
    const assessedHolders = new Map<string, BranchClass | undefined>();
    return (holder: RemoteBranch): BranchClass | undefined => {
        if (assessedHolders.has(holder.name)) {
            return assessedHolders.get(holder.name);
        }
        const planned = input.survivalClasses.get(holder.name);
        let resolved = planned;
        if (input.unreadableSupersession.has(holder.name)) {
            resolved = hasProvenOpenBaseDependent(requiredListing(input.dependents, holder.name))
                ? 'open'
                : 'superseded';
        } else if (planned === 'unmerged' && !input.isSelected(holder.name)) {
            const assessment = assessSupersession(
                holder,
                requiredListing(input.prMap, holder.name).pullRequests,
                input.evidence,
                input.log
            );
            if (assessment.kind === 'superseded' || assessment.kind === 'unreadable') {
                resolved = hasProvenOpenBaseDependent(requiredListing(input.dependents, holder.name))
                    ? 'open'
                    : 'superseded';
            }
        }
        assessedHolders.set(holder.name, resolved);
        return resolved;
    };
}
