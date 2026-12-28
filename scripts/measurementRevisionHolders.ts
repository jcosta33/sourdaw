import { REQUIRED_BASE_BRANCH, REQUIRED_REPOSITORY } from './githubAppIdentity.ts';

export const MEASUREMENT_REVISION = /^[0-9a-f]{40}$/u;

export type RemoteBranch = { name: string; tip: string };
export type BranchRevisionReader = {
    baseBranchTip: () => RemoteBranch;
    branchHoldsRevision: (branch: RemoteBranch, revision: string) => boolean;
};
export type BranchClass =
    'protected' | 'unlisted' | 'open' | 'unpublished' | 'moved' | 'unmerged' | 'superseded' | 'spent';

/** The classes `branch:prune` deletes: both lose the branch once nothing else needs its commits. */
export function isDeletableClass(branchClass: BranchClass | undefined): boolean {
    return branchClass === 'spent' || branchClass === 'superseded';
}

type Gh = (args: string[]) => string;

export type CompareRetryOptions = {
    retryDelaysMs?: readonly number[];
    sleep?: (ms: number) => void;
};

const DEFAULT_COMPARE_RETRY_DELAYS_MS: readonly number[] = [250, 1000];

const TRANSIENT_HTTP_5XX = /\bHTTP 5\d\d\b/u;
const TRANSIENT_UNPARSEABLE_BODY =
    /unexpected end of JSON input|unexpected EOF|\bEOF\b|invalid character .* looking for beginning/iu;
const TRANSIENT_NETWORK_ERROR =
    /ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|socket hang up|connection reset|TLS handshake timeout|i\/o timeout|timed out/iu;
const HTTP_4XX = /\bHTTP 4\d\d\b/u;

function defaultSyncSleep(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
}

export class MeasurementCompareError extends Error {
    override readonly name = 'MeasurementCompareError';
    readonly branch: RemoteBranch;
    readonly revision: string;
    readonly attempts: number;

    constructor(branch: RemoteBranch, revision: string, cause: unknown, attempts = 1) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        const attemptSuffix = attempts > 1 ? ` after ${attempts} attempts` : '';
        super(
            `measurement revision compare failed for branch ${branch.name} (${branch.tip}) against ${revision}${attemptSuffix}: ${detail}`,
            { cause }
        );
        this.branch = branch;
        this.revision = revision;
        this.attempts = attempts;
    }
}

export function isTransientCompareError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false;
    }
    const { message } = error;
    if (isUnresolvableRevisionError(error) || HTTP_4XX.test(message)) {
        return false;
    }
    return (
        TRANSIENT_HTTP_5XX.test(message) ||
        TRANSIENT_UNPARSEABLE_BODY.test(message) ||
        TRANSIENT_NETWORK_ERROR.test(message)
    );
}

function wrapCompareError(branch: RemoteBranch, revision: string, error: unknown): Error {
    if (error instanceof MeasurementCompareError) {
        return error;
    }
    return new MeasurementCompareError(branch, revision, error);
}

/**
 * The tracked tables that record the source revision their measured digests were taken against.
 * `assertGrandBouleMeasurementAdmission` resolves each recorded `sourceRevision` by SHA, so the
 * revision has to stay reachable from some remote branch (#4364, ADR 0038). The revisions
 * themselves are read from these tables at run time, so a re-measurement protects its own revision
 * without editing this guard.
 */
const RECORDED_MEASUREMENT_TABLES = ['crates/daw-dsp/benches/quantum-cost-table.json'] as const;

/**
 * Every full-hexadecimal `sourceRevision` the supplied table contents record, deduplicated.
 * Deriving the revisions from what the tracked tables say at run time is what lets a future
 * re-measurement protect its own revision without editing the guard (#4364).
 */
export function recordedRevisionsInTables(tables: string[]): string[] {
    const recorded = tables
        .map((table) => (JSON.parse(table) as { sourceRevision?: unknown }).sourceRevision)
        .filter((revision): revision is string => typeof revision === 'string' && MEASUREMENT_REVISION.test(revision));
    return [...new Set(recorded)].sort();
}

export function fetchRecordedMeasurementRevisions(gh: Gh): string[] {
    const tables = RECORDED_MEASUREMENT_TABLES.map((path) =>
        gh([
            'api',
            '-H',
            'Accept: application/vnd.github.raw',
            `repos/${REQUIRED_REPOSITORY}/contents/${path}?ref=${REQUIRED_BASE_BRANCH}`,
        ])
    );
    return recordedRevisionsInTables(tables);
}

/**
 * Whether the revision is an ancestor of (or equal to) the branch tip. GitHub answers it, not the
 * local checkout: `origin/*` tracking refs can be stale or absent, and remote reachability is the
 * property the admission depends on. A comparison that cannot be answered throws rather than
 * guessing about an irreversible delete.
 */
export function branchHoldsRevision(
    branch: RemoteBranch,
    revision: string,
    gh: Gh,
    options?: CompareRetryOptions
): boolean {
    const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_COMPARE_RETRY_DELAYS_MS;
    const sleep = options?.sleep ?? defaultSyncSleep;

    for (let attempt = 1; attempt <= retryDelaysMs.length + 1; attempt += 1) {
        if (attempt > 1) {
            const delay = retryDelaysMs[attempt - 2];
            if (delay !== undefined) {
                sleep(delay);
            }
        }
        try {
            const status = gh([
                'api',
                `repos/${REQUIRED_REPOSITORY}/compare/${revision}...${branch.tip}`,
                '--jq',
                '.status',
            ]);
            return status === 'ahead' || status === 'identical';
        } catch (error) {
            if (isUnresolvableRevisionError(error)) {
                throw error;
            }
            if (isTransientCompareError(error) && attempt <= retryDelaysMs.length) {
                continue;
            }
            throw new MeasurementCompareError(branch, revision, error, attempt);
        }
    }

    throw new MeasurementCompareError(branch, revision, new Error('retry loop exited unexpectedly'), 0);
}

/**
 * Whether GitHub answered that it cannot resolve a comparison at all. The text is the only status
 * signal the gh wrapper carries, and the exact shape was reproduced read-only against the live API
 * with
 * `gh api repos/:owner/:repo/compare/0000000000000000000000000000000000000000...<tip> --jq .status`.
 *
 * The identical answer covers a missing revision and an unresolvable branch tip, so this alone
 * never proves a revision gone: it only means the pair could not be compared.
 */
export function isUnresolvableRevisionError(error: unknown): error is Error {
    if (error instanceof MeasurementCompareError) {
        return false;
    }
    return error instanceof Error && /\bHTTP 404\b/u.test(error.message);
}

/**
 * Whether the base comparison answered that the revision is not reachable from the base tip, or
 * itself could not resolve the revision. Both outcomes mean the same thing for a recorded
 * revision, because the base branch tip reaches every revision `main` holds. An unanswerable
 * failure is anything else and stays unanswerable.
 */
function revisionMissingFromBase(
    revision: string,
    port: BranchRevisionReader,
    compare: (branch: RemoteBranch, revision: string) => boolean
): boolean {
    const baseBranch = port.baseBranchTip();
    try {
        return !compare(baseBranch, revision);
    } catch (error) {
        if (isUnresolvableRevisionError(error)) {
            return true;
        }
        throw wrapCompareError(baseBranch, revision, error);
    }
}

type Comparisons = { holding: RemoteBranch[]; unresolved: Error | undefined };

function compareWithRevision(branches: RemoteBranch[], revision: string, port: BranchRevisionReader): Comparisons {
    const holding: RemoteBranch[] = [];
    let unresolved: Error | undefined;
    for (const branch of branches) {
        try {
            if (port.branchHoldsRevision(branch, revision)) {
                holding.push(branch);
            }
        } catch (error) {
            if (!isUnresolvableRevisionError(error)) {
                throw wrapCompareError(branch, revision, error);
            }
            unresolved = error;
        }
    }
    return { holding, unresolved };
}

/**
 * The branches whose tips reach the revision. Candidates go first: a revision none of them holds
 * cannot be lost by this run, so the rest of the remote is not compared. Otherwise every other
 * branch is compared too, so a branch that cannot be compared never hides a later holder. A 404 on
 * one branch means that pair cannot be compared, not that the revision is gone, so it is held back
 * while the scan continues. If no branch anywhere holds the revision, the base comparison decides
 * whether the revision itself is missing and the run reports and skips it, or the comparison was
 * merely unanswerable and the failure propagates. Any non-404 comparison failure propagates
 * immediately, deleting nothing.
 */
function resolveRevisionHolders(
    branches: RemoteBranch[],
    candidates: RemoteBranch[],
    revision: string,
    port: BranchRevisionReader,
    log: (message: string) => void
): RemoteBranch[] {
    const fromCandidates = compareWithRevision(candidates, revision, port);
    if (fromCandidates.holding.length === 0 && fromCandidates.unresolved === undefined) {
        return [];
    }
    const others = branches.filter((branch) => !candidates.includes(branch));
    const fromOthers = compareWithRevision(others, revision, port);
    const holding = [...fromCandidates.holding, ...fromOthers.holding];
    const unresolved = fromOthers.unresolved ?? fromCandidates.unresolved;
    if (holding.length > 0 || unresolved === undefined) {
        return holding;
    }
    if (!MEASUREMENT_REVISION.test(revision)) {
        throw unresolved;
    }
    if (!revisionMissingFromBase(revision, port, (branch, candidate) => port.branchHoldsRevision(branch, candidate))) {
        throw unresolved;
    }
    log(`unresolvable measurement revision ${revision}: no remote branch holds it`);
    return [];
}

/**
 * Retains a spent or superseded branch when deleting it would make a recorded measurement source revision
 * unreachable. `assertGrandBouleMeasurementAdmission` resolves that revision by SHA, and a squash
 * merge never makes a measured lane head an ancestor of `main`, so its lane branch is often the
 * only remote holder; pruning it breaks the required Gate on `main` for every later pull request
 * with no source change to blame (#4364).
 *
 * A revision some surviving branch still holds pins nothing, and one no branch holds at all is
 * already unresolvable, so both cases prune as before. A retained branch is reclassified as `open`
 * (kept) exactly like the base-dependent guard, leaving the plan's shape intact. A revision proven
 * gone from the remote is reported by name and skipped, because a stale table entry must not abort
 * a plan that has no other reason to stop; a comparison nothing can answer still refuses.
 *
 * `runBranches` are the only ones this run may delete, so they alone decide whether a revision
 * is at risk. A holder survives only if `holderClass` says no prune could delete it: another run
 * may delete a branch this one was not asked for.
 */
export function retainMeasurementRevisionHolders(
    branches: RemoteBranch[],
    runBranches: RemoteBranch[],
    classes: Map<string, BranchClass>,
    holderClass: (branch: RemoteBranch) => BranchClass | undefined,
    port: BranchRevisionReader & { recordedMeasurementRevisions: () => string[] },
    log: (message: string) => void
): void {
    for (const revision of port.recordedMeasurementRevisions()) {
        // Read per revision: an earlier one may have reclassified a branch as `open`.
        const candidates = runBranches.filter((branch) => isDeletableClass(classes.get(branch.name)));
        const holders = resolveRevisionHolders(branches, candidates, revision, port, log);
        if (holders.some((branch) => !isDeletableClass(holderClass(branch)))) {
            continue;
        }
        for (const branch of holders) {
            classes.set(branch.name, 'open');
            log(`kept ${branch.name}: last remote holder of recorded measurement revision ${revision}`);
        }
    }
}
