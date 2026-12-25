import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    AUTHOR_BOT_NODE_ID,
    REQUIRED_BASE_BRANCH,
    REQUIRED_REPOSITORY,
    assertRequiredRepository,
    assertTrustedExecutingBlob,
    authenticateRole,
    isAuthorBotNodeId,
    originMainBlob,
    resolvePrimaryRoot,
    spawnCapture,
    type GhSession,
} from './githubAppIdentity.ts';
import { LEDGER_MEASUREMENT_WORKFLOW_PATH } from './lintLedgerCrossing.ts';
import {
    branchHoldsRevision,
    fetchRecordedMeasurementRevisions,
    isDeletableClass,
    retainMeasurementRevisionHolders,
    type BranchClass,
    type CompareRetryOptions,
    type RemoteBranch,
} from './measurementRevisionHolders.ts';
import {
    fail,
    PR_STATE,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    type PullRequestState,
} from './prContract.ts';
import {
    applyStaleLedgerBranches,
    isLedgerMeasurementBranch,
    planLedgerMeasurementBranches,
} from './pruneLedgerMeasurementBranches.ts';
import {
    deleteRemoteBranch,
    fetchBranchTip,
    fetchRepositoryId,
    fetchRetainedPullHead,
    listLiveLedgerMeasurementBranches,
    listOpenPullRequestHeads,
    listRemoteBranches,
    pullRequestsForBranches,
    queryBaseDependents,
    type BranchPullRequest,
    type DeleteOutcome,
    type Gh,
    type PullRequestListing,
} from './pruneRemoteBranchesGithub.ts';
import {
    supersededClaimFor,
    supersededDeletedLine,
    supersededPlanLine,
    type SupersededClaim,
    type SupersessionEvidencePort,
} from './pruneSupersededBranches.ts';
import {
    readPullRequestComments,
    readPullRequestReopenedAt,
    readReplacementPullRequest,
} from './supersessionReceipt.ts';

export type { PullRequestState };

export type PruneRemoteBranchesPort = {
    listBranches: () => RemoteBranch[];
    pullRequestsFor: (branches: string[]) => Map<string, PullRequestListing>;
    baseDependentsFor: (branches: string[]) => Map<string, PullRequestListing>;
    branchTip: (name: string) => string | undefined;
    deleteBranch: (branch: RemoteBranch) => DeleteOutcome;
    recordedMeasurementRevisions: () => string[];
    baseBranchTip: () => RemoteBranch;
    branchHoldsRevision: (branch: RemoteBranch, revision: string) => boolean;
    openPullRequestHeads: () => { heads: string[]; complete: boolean };
    liveLedgerMeasurementBranches: () => string[];
    supersession: SupersessionEvidencePort;
};

export type PruneRemoteBranchesArgs = { apply: boolean; limit?: number; help: boolean; branches?: string[] };

const usage = 'usage: pnpm branch:prune [--apply] [--limit <n>] [--branch <name>]...';
const BATCH_SIZE = 50;

export function parsePruneRemoteBranchesArgs(args: string[]): PruneRemoteBranchesArgs {
    if (args.length === 1 && args[0] === '--help') {
        return { apply: false, help: true };
    }
    let apply = false;
    let limit: number | undefined;
    let branches: string[] | undefined;
    let index = 0;
    while (index < args.length) {
        const arg = args[index];
        if (arg === '--apply') {
            apply = true;
            index += 1;
            continue;
        }
        if (arg === '--limit') {
            limit = parsePositiveLimit(args[index + 1]);
            index += 2;
            continue;
        }
        if (arg === '--branch') {
            const name = parseBranchSelector(args[index + 1]);
            branches ??= [];
            if (!branches.includes(name)) {
                branches.push(name);
            }
            index += 2;
            continue;
        }
        fail(usage);
    }
    return { apply, limit, help: false, branches };
}

function parseBranchSelector(value: string | undefined): string {
    if (value === undefined || value === '' || value.startsWith('-')) {
        fail(usage);
    }
    try {
        spawnCapture('git', ['check-ref-format', `refs/heads/${value}`]);
    } catch {
        fail(usage);
    }
    return value;
}

function parsePositiveLimit(value: string | undefined): number {
    if (value === undefined || !/^[0-9]+$/.test(value)) {
        fail(usage);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        fail(usage);
    }
    return parsed;
}

export function classifyRemoteBranch(
    branch: RemoteBranch,
    pullRequests: BranchPullRequest[],
    complete: boolean
): BranchClass {
    if (branch.name === REQUIRED_BASE_BRANCH) {
        return 'protected';
    }
    if (!complete) {
        return 'unlisted';
    }
    if (pullRequests.some((pullRequest) => pullRequest.state === PR_STATE.OPEN)) {
        return 'open';
    }
    if (pullRequests.length === 0) {
        return 'unpublished';
    }
    if (!pullRequests.some((pullRequest) => pullRequest.headRefOid === branch.tip)) {
        return 'moved';
    }
    if (!pullRequests.some((pullRequest) => landedTip(branch, pullRequest))) {
        return 'unmerged';
    }
    return 'spent';
}

/**
 * A merge into main is what makes a branch spent: a child merged into its parent's branch has not
 * reached main yet. A closed-unmerged pull request leaves its commits nowhere else, so it never
 * counts here; one branch of that kind is released only through the separate, receipt-backed
 * `superseded` route (`supersededClaimFor`), which `classifyWithSupersession` layers on top.
 */
function landedTip(branch: RemoteBranch, pullRequest: BranchPullRequest): boolean {
    return (
        pullRequest.state === PR_STATE.MERGED &&
        pullRequest.baseRefName === REQUIRED_BASE_BRANCH &&
        pullRequest.headRefOid === branch.tip
    );
}

function batchNames(names: string[], size: number): string[][] {
    const batches: string[][] = [];
    for (let index = 0; index < names.length; index += size) {
        batches.push(names.slice(index, index + size));
    }
    return batches;
}

function fetchPullRequestsInBatches(names: string[], port: PruneRemoteBranchesPort): Map<string, PullRequestListing> {
    const result = new Map<string, PullRequestListing>();
    for (const batch of batchNames(names, BATCH_SIZE)) {
        const batchResult = port.pullRequestsFor(batch);
        for (const name of batch) {
            const listing = batchResult.get(name);
            if (listing === undefined) {
                fail(`missing pull-request batch result for ${name}`);
            }
            result.set(name, listing);
        }
    }
    return result;
}

function fetchBaseDependentsInBatches(names: string[], port: PruneRemoteBranchesPort): Map<string, PullRequestListing> {
    const result = new Map<string, PullRequestListing>();
    for (const batch of batchNames(names, BATCH_SIZE)) {
        let batchResult: Map<string, PullRequestListing>;
        try {
            batchResult = port.baseDependentsFor(batch);
        } catch {
            batchResult = new Map();
        }
        for (const name of batch) {
            result.set(name, batchResult.get(name) ?? { pullRequests: [], complete: false });
        }
    }
    return result;
}

function dependentBlockReason(listing: PullRequestListing): string | undefined {
    if (!listing.complete) {
        return 'base-dependent pull requests not fully listed';
    }
    const dependent = listing.pullRequests.find((pullRequest) => pullRequest.state === PR_STATE.OPEN);
    return dependent === undefined ? undefined : `open base-dependent pull request #${dependent.number}`;
}

function requireListing(prMap: Map<string, PullRequestListing>, name: string): PullRequestListing {
    const listing = prMap.get(name);
    if (listing === undefined) {
        fail(`missing pull-request listing for ${name}`);
    }
    return listing;
}

type Classification = { branchClass: BranchClass; claim?: SupersededClaim };

/** Only a branch that is otherwise `unmerged` is asked for supersession evidence, which bounds the reads. */
function classifyWithSupersession(
    branch: RemoteBranch,
    listing: PullRequestListing,
    port: PruneRemoteBranchesPort,
    log: (message: string) => void
): Classification {
    const branchClass = classifyRemoteBranch(branch, listing.pullRequests, listing.complete);
    if (branchClass !== 'unmerged') {
        return { branchClass };
    }
    const claim = supersededClaimFor(branch, listing.pullRequests, port.supersession, log);
    return claim === undefined ? { branchClass } : { branchClass: 'superseded', claim };
}

/** An unselected branch keeps its ordinary class; its evidence is read only if it holds a recorded revision. */
function classifyForRun(
    branch: RemoteBranch,
    listing: PullRequestListing,
    selected: boolean,
    port: PruneRemoteBranchesPort,
    log: (message: string) => void
): Classification {
    if (selected) {
        return classifyWithSupersession(branch, listing, port, log);
    }
    return { branchClass: classifyRemoteBranch(branch, listing.pullRequests, listing.complete) };
}

function classifyBranches(
    branches: RemoteBranch[],
    isSelected: (name: string) => boolean,
    prMap: Map<string, PullRequestListing>,
    port: PruneRemoteBranchesPort,
    log: (message: string) => void
): { classes: Map<string, BranchClass>; claims: Map<string, SupersededClaim> } {
    const classes = new Map<string, BranchClass>();
    const claims = new Map<string, SupersededClaim>();
    for (const branch of branches) {
        const listing = requireListing(prMap, branch.name);
        const { branchClass, claim } = classifyForRun(branch, listing, isSelected(branch.name), port, log);
        classes.set(branch.name, branchClass);
        if (claim !== undefined) {
            claims.set(branch.name, claim);
        }
    }
    return { classes, claims };
}

function countByClass(classes: Map<string, BranchClass>): Record<BranchClass, number> {
    const counts: Record<BranchClass, number> = {
        protected: 0,
        unlisted: 0,
        open: 0,
        unpublished: 0,
        moved: 0,
        unmerged: 0,
        superseded: 0,
        spent: 0,
    };
    for (const value of classes.values()) {
        counts[value] += 1;
    }
    return counts;
}

function matchingPullRequest(branch: RemoteBranch, pullRequests: BranchPullRequest[]): BranchPullRequest {
    const matching = pullRequests.find((pullRequest) => landedTip(branch, pullRequest));
    if (matching === undefined) {
        fail(`spent branch ${branch.name} has no matching pull request`);
    }
    return matching;
}

function deletedLine(
    branch: RemoteBranch,
    pullRequests: BranchPullRequest[],
    claim: SupersededClaim | undefined
): string {
    if (claim !== undefined) {
        return supersededDeletedLine(branch, claim);
    }
    const pr = matchingPullRequest(branch, pullRequests);
    return `deleted ${branch.name} (${branch.tip.slice(0, 9)}, #${pr.number} ${pr.state})`;
}

function printNamesUnderHeading(
    branchClass: BranchClass,
    branches: RemoteBranch[],
    classes: Map<string, BranchClass>,
    log: (message: string) => void
): void {
    log(`${branchClass}:`);
    for (const branch of branches) {
        if (classes.get(branch.name) === branchClass) {
            log(`  ${branch.name}`);
        }
    }
}

function printUnlistedBranches(
    branches: RemoteBranch[],
    classes: Map<string, BranchClass>,
    log: (message: string) => void
): void {
    for (const branch of branches) {
        if (classes.get(branch.name) === 'unlisted') {
            log(`kept ${branch.name}: pull requests not fully listed`);
        }
    }
}

function printPlan(
    branches: RemoteBranch[],
    classes: Map<string, BranchClass>,
    prMap: Map<string, PullRequestListing>,
    claims: Map<string, SupersededClaim>,
    log: (message: string) => void
): void {
    const counts = countByClass(classes);
    for (const branchClass of Object.keys(counts) as BranchClass[]) {
        log(`${branchClass}: ${counts[branchClass]}`);
    }
    for (const branch of branches) {
        const claim = claims.get(branch.name);
        if (classes.get(branch.name) === 'superseded' && claim !== undefined) {
            log(supersededPlanLine(branch, claim));
        }
        if (classes.get(branch.name) === 'spent') {
            const pr = matchingPullRequest(branch, requireListing(prMap, branch.name).pullRequests);
            log(`spent ${branch.name} ${branch.tip.slice(0, 9)} #${pr.number}:${pr.state}`);
        }
    }
    printNamesUnderHeading('moved', branches, classes, log);
    printNamesUnderHeading('unmerged', branches, classes, log);
    printNamesUnderHeading('unpublished', branches, classes, log);
    printUnlistedBranches(branches, classes, log);
}

type ApplyOutcome = {
    deleted: number;
    alreadyGone: number;
    keptAtRecheck: number;
    attempted: number;
    stopped: boolean;
};

function applyDeletion(
    branch: RemoteBranch,
    deletedLine: string,
    port: PruneRemoteBranchesPort,
    log: (message: string) => void
): DeleteOutcome {
    const outcome = port.deleteBranch(branch);
    if (outcome === 'deleted') {
        log(deletedLine);
    } else if (outcome === 'moved') {
        log(`kept ${branch.name}: moved at delete`);
    } else {
        log(`already gone ${branch.name}`);
    }
    return outcome;
}

function recheckDisplayClass(recheckClass: BranchClass, tipMoved: boolean): BranchClass | 'moved' {
    return isDeletableClass(recheckClass) && tipMoved ? 'moved' : recheckClass;
}

function applySpentBranches(
    spent: RemoteBranch[],
    claims: Map<string, SupersededClaim>,
    limit: number,
    port: PruneRemoteBranchesPort,
    log: (message: string) => void
): ApplyOutcome {
    const toAttempt = spent.slice(0, limit);
    let deleted = 0;
    let alreadyGone = 0;
    let keptAtRecheck = 0;
    for (const branch of toAttempt) {
        const freshTip = port.branchTip(branch.name);
        if (freshTip === undefined) {
            alreadyGone += 1;
            log(`already gone ${branch.name}`);
            continue;
        }
        const freshListing = requireListing(port.pullRequestsFor([branch.name]), branch.name);
        const { branchClass: recheckClass, claim: freshClaim } = classifyWithSupersession(
            { name: branch.name, tip: freshTip },
            freshListing,
            port,
            log
        );
        const tipMoved = freshTip !== branch.tip;
        const expectedClass = claims.has(branch.name) ? 'superseded' : 'spent';
        if (recheckClass !== expectedClass || tipMoved) {
            keptAtRecheck += 1;
            log(`kept ${branch.name}: ${recheckDisplayClass(recheckClass, tipMoved)} at re-check`);
            continue;
        }
        let freshDependents: PullRequestListing;
        try {
            freshDependents = requireListing(port.baseDependentsFor([branch.name]), branch.name);
        } catch {
            freshDependents = { pullRequests: [], complete: false };
        }
        const dependentReason = dependentBlockReason(freshDependents);
        if (dependentReason !== undefined) {
            keptAtRecheck += 1;
            log(`kept ${branch.name}: ${dependentReason} at re-check`);
            continue;
        }
        let outcome: DeleteOutcome;
        try {
            outcome = applyDeletion(branch, deletedLine(branch, freshListing.pullRequests, freshClaim), port, log);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log(`stopped after ${deleted} deletions: ${message}`);
            return { deleted, alreadyGone, keptAtRecheck, attempted: toAttempt.length, stopped: true };
        }
        if (outcome === 'deleted') {
            deleted += 1;
        } else if (outcome === 'moved') {
            keptAtRecheck += 1;
        } else {
            alreadyGone += 1;
        }
    }
    return { deleted, alreadyGone, keptAtRecheck, attempted: toAttempt.length, stopped: false };
}

export function pruneRemoteBranches(
    args: PruneRemoteBranchesArgs,
    port: PruneRemoteBranchesPort,
    log: (message: string) => void
): number {
    const listed = port.listBranches();
    const selectedNames = args.branches === undefined ? undefined : new Set(args.branches);
    for (const name of selectedNames ?? []) {
        if (!listed.some((branch) => branch.name === name)) {
            fail(`unknown remote branch: ${name}`);
        }
    }
    const isSelected = (name: string): boolean => selectedNames === undefined || selectedNames.has(name);
    const staleLedger = planLedgerMeasurementBranches(
        listed.filter((branch) => isLedgerMeasurementBranch(branch) && isSelected(branch.name)),
        port,
        log
    );
    const branches = listed.filter((branch) => !isLedgerMeasurementBranch(branch));
    const prMap = fetchPullRequestsInBatches(
        branches.map((branch) => branch.name),
        port
    );
    const { classes, claims } = classifyBranches(branches, isSelected, prMap, port, log);
    const dependents = fetchBaseDependentsInBatches(
        branches.map((branch) => branch.name),
        port
    );
    for (const branch of branches) {
        if (!isDeletableClass(classes.get(branch.name))) {
            continue;
        }
        const reason = dependentBlockReason(requireListing(dependents, branch.name));
        if (reason !== undefined) {
            classes.set(branch.name, 'open');
            log(`kept ${branch.name}: ${reason}`);
        }
    }
    const selectedBranches = branches.filter((branch) => isSelected(branch.name));
    // A copy: the guard reopens branches as it goes, and that must not make one a survivor later.
    const classesBeforeRevisionGuard = new Map(classes);
    const holderClass = (holder: RemoteBranch): BranchClass | undefined => {
        const planned = classesBeforeRevisionGuard.get(holder.name);
        if (planned !== 'unmerged' || isSelected(holder.name)) {
            return planned;
        }
        // The class a run naming this holder would plan.
        const { branchClass } = classifyWithSupersession(holder, requireListing(prMap, holder.name), port, log);
        if (
            branchClass === 'superseded' &&
            dependentBlockReason(requireListing(dependents, holder.name)) !== undefined
        ) {
            return 'open';
        }
        return branchClass;
    };
    retainMeasurementRevisionHolders(branches, selectedBranches, classes, holderClass, port, log);
    const selectedClasses = new Map(Array.from(classes).filter(([name]) => isSelected(name)));
    printPlan(selectedBranches, selectedClasses, prMap, claims, log);
    const spent = selectedBranches
        .filter((branch) => isDeletableClass(classes.get(branch.name)))
        .sort((left, right) => left.name.localeCompare(right.name));
    if (!args.apply) {
        log(`dry run: ${spent.length} branches would be deleted; pass --apply to delete`);
        if (staleLedger.length > 0) {
            log(`dry run: ${staleLedger.length} stale ledger-measurement branches would be deleted`);
        }
        return 0;
    }
    const result = applySpentBranches(spent, claims, args.limit ?? Infinity, port, log);
    if (result.stopped) {
        return 1;
    }
    if (!applyStaleLedgerBranches(staleLedger, args.limit ?? Infinity, port, log)) {
        return 1;
    }
    const remaining = spent.length - result.attempted;
    log(
        `deleted ${result.deleted}, already gone ${result.alreadyGone}, kept at re-check ${result.keptAtRecheck}, remaining spent ${remaining}`
    );
    return 0;
}

export function shellPort(
    session: GhSession,
    cwd = process.cwd(),
    compareRetry?: CompareRetryOptions
): PruneRemoteBranchesPort {
    const primaryRoot = resolvePrimaryRoot((cmd, args, dir) => spawnCapture(cmd, args, { cwd: dir }), cwd);
    const gh: Gh = (args) => spawnCapture('gh', args, { cwd: primaryRoot, env: session.env });
    let repositoryId: string | undefined;
    return {
        listBranches: () => listRemoteBranches(gh),
        pullRequestsFor: (names) => pullRequestsForBranches(names, gh),
        baseDependentsFor: (names) => queryBaseDependents(names, gh),
        branchTip: (name) => fetchBranchTip(name, gh),
        deleteBranch: (branch) => {
            repositoryId ??= fetchRepositoryId(gh);
            return deleteRemoteBranch(branch, repositoryId, gh, (name) => fetchBranchTip(name, gh));
        },
        recordedMeasurementRevisions: () => fetchRecordedMeasurementRevisions(gh),
        baseBranchTip: () => {
            const base = listRemoteBranches(gh).find((branch) => branch.name === REQUIRED_BASE_BRANCH);
            if (base === undefined) {
                fail(`remote branch listing is missing ${REQUIRED_BASE_BRANCH}`);
            }
            return base;
        },
        branchHoldsRevision: (branch, revision) => branchHoldsRevision(branch, revision, gh, compareRetry),
        openPullRequestHeads: () => listOpenPullRequestHeads(gh),
        liveLedgerMeasurementBranches: () =>
            listLiveLedgerMeasurementBranches(gh, LEDGER_MEASUREMENT_WORKFLOW_PATH.slice('.github/workflows/'.length)),
        supersession: {
            comments: (number) => readPullRequestComments(gh, REQUIRED_REPOSITORY, number),
            reopenedAt: (number) => readPullRequestReopenedAt(gh, REQUIRED_REPOSITORY, number),
            replacement: (number) => readReplacementPullRequest(gh, REQUIRED_REPOSITORY, number),
            retainedPullHead: (number) => fetchRetainedPullHead(number, gh),
        },
    };
}

/**
 * The launcher hands its runner the primary root, the commit it pinned, and the git and gh it froze.
 * A run without them was not launched through the protected primary checkout, whose snapshot is the
 * only source of this closure trusted beside the author key, so it stops before authenticating.
 */
export function trustedPruneRuntime(env: NodeJS.ProcessEnv): { primaryRoot: string; originCommit: string } {
    const primaryRoot = env[TRUSTED_PRIMARY_ROOT_ENV];
    const originCommit = env[TRUSTED_ORIGIN_COMMIT_ENV];
    const gitPath = env[TRUSTED_GIT_PATH_ENV];
    const ghPath = env[TRUSTED_GH_PATH_ENV];
    if (
        primaryRoot === undefined ||
        originCommit === undefined ||
        gitPath === undefined ||
        ghPath === undefined ||
        !isAbsolute(primaryRoot) ||
        !isAbsolute(gitPath) ||
        !isAbsolute(ghPath) ||
        !/^[0-9a-f]{40,64}$/.test(originCommit)
    ) {
        fail('branch:prune must run through the protected primary checkout launcher');
    }
    return { primaryRoot, originCommit };
}

export async function runPruneRemoteBranchesCli(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const parsed = parsePruneRemoteBranchesArgs(args);
    if (parsed.help) {
        console.log(`Usage: ${usage.slice('usage: '.length)}`);
        return 0;
    }
    const { primaryRoot, originCommit } = trustedPruneRuntime(env);
    assertTrustedExecutingBlob(
        'scripts/pruneRemoteBranches.ts',
        fileURLToPath(import.meta.url),
        originMainBlob('scripts/pruneRemoteBranches.ts', primaryRoot, undefined, 'git', originCommit)
    );
    const auth = await authenticateRole({ primaryRoot, role: 'author' });
    try {
        if (!isAuthorBotNodeId(auth.minted.actorNodeId)) {
            fail(`minted actor ${auth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
        }
        assertRequiredRepository(
            spawnCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
                env: auth.session.env,
                cwd: primaryRoot,
            })
        );
        return pruneRemoteBranches(parsed, shellPort(auth.session, primaryRoot), (message) => console.log(message));
    } finally {
        auth.session.dispose();
    }
}
