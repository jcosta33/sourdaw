import { GITHUB_ACTIONS_APP_NODE_ID } from './deliverGithubRest.ts';
import { AUTHOR_BOT_NODE_ID, isAuthorBotNodeId, type MintPermissions } from './githubAppIdentity.ts';
import {
    LEDGER_MEASUREMENT_BRANCH_PREFIX,
    LEDGER_MEASUREMENT_JOB_NAME,
    LEDGER_MEASUREMENT_RUN_NAME_PREFIX,
    LEDGER_MEASUREMENT_WORKFLOW_PATH,
    ledgerMeasurementBranch,
    ledgerMeasurementRefPair,
    lintLedgerCrossingRefusal,
    type CrossingSinceMeasuredMain,
    type LedgerMeasurementPair,
    type LedgerMeasurementStanding,
    type LintLedgerCrossing,
} from './lintLedgerCrossing.ts';
import { fail } from './prContract.ts';

/**
 * When a pull request crosses a lint ledger and no measurement admits it, delivery creates the pair's
 * `ledger-measurement/<head>/<main>` branch, which needs contents write, and dispatches
 * `ledger-measurement.yml` on it, which needs actions write. Only that dispatch path mints this set,
 * in a token of its own, so an ordinary delivery's token never carries actions write.
 */
export const DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS = {
    actions: 'write',
    contents: 'write',
} as const satisfies MintPermissions;

/** One `ledger-measurement.yml` run as GitHub's REST API lists it; `displayTitle` is its run-name. */
export type LedgerMeasurementRun = {
    id: number;
    runNumber: number;
    runAttempt: number;
    path: string;
    event: string;
    headBranch: string | null;
    headSha: string;
    displayTitle: string;
    status: string;
    conclusion: string | null;
    htmlUrl: string;
    checkSuiteId: number;
};

/** The latest attempt's jobs of one run, and the app its check suite belongs to. */
export type LedgerMeasurementJobs = {
    appNodeId: string | null;
    jobs: Array<{ name: string; conclusion: string | null }>;
};

/** One branch under `refs/heads/ledger-measurement/<head>/` and the commit it points at. */
export type LedgerMeasurementRef = { ref: string; sha: string };

/**
 * The measurement-branch writes, kept off `DeliveryPort` so only the coordinator's dispatch token
 * and its post-merge sweep reach them.
 */
export type LedgerMeasurementRefPort = {
    /** Every branch whose name starts `ledger-measurement/<head>/`, read completely or not at all. */
    headRefs: (head: string) => LedgerMeasurementRef[];
    /** Every run not yet completed, read in full for each live status with no time bound. */
    liveLedgerMeasurementRuns: () => LedgerMeasurementRun[];
    /** Whether `sha` is the fetched `origin/main` or an ancestor of it. */
    mainContains: (sha: string) => boolean;
    /** Creates `ref` at `sha` and never moves an existing ref. */
    createRef: (ref: string, sha: string) => void;
    deleteRef: (ref: string) => void;
    /** Dispatches the measurement of `head` on `branch`; the run URL when GitHub returns one. */
    dispatch: (branch: string, head: string) => { url: string | undefined };
    log: (message: string) => void;
};

/** The reads the standing of a measurement needs; `DeliveryPort` carries them. */
export type LedgerMeasurementReadPort = {
    /** Read from fetched object data only: what `main` crossed since a measured `main`. */
    lintLedgerCrossingSince: (measuredMain: string, main: string, headRefOid: string) => CrossingSinceMeasuredMain;
    /**
     * The runs of the last `LEDGER_MEASUREMENT_LISTING_DAYS`, read completely or not at all. Used only
     * to find older mains a head was measured on; each one's verdict is read from its pair listing.
     */
    ledgerMeasurementRuns: () => LedgerMeasurementRun[];
    /** Every run on one pair's branch, with no time bound, read completely or not at all. */
    ledgerMeasurementPairRuns: (pair: LedgerMeasurementPair) => LedgerMeasurementRun[];
    /** Every run not yet completed, read in full for each live status with no time bound. */
    liveLedgerMeasurementRuns: () => LedgerMeasurementRun[];
    ledgerMeasurementJobs: (
        run: Pick<LedgerMeasurementRun, 'id' | 'runAttempt' | 'checkSuiteId'>
    ) => LedgerMeasurementJobs;
};

export type LedgerCrossingPort = LedgerMeasurementReadPort & {
    /**
     * Read from fetched object data only: the lint ledgers a head and the fetched `origin/main` both
     * changed since their merge base.
     */
    lintLedgerCrossing: (headRefOid: string) => LintLedgerCrossing;
    log: (message: string) => void;
};

/**
 * The ruleset is non-strict, so `Gate` measured the head merged into an older `main`. Lint ledgers
 * bind exact per-file figures, and a file both sides changed since the merge base can combine two
 * green measurements into a red `main`. A crossing is admitted only on a successful
 * `ledger-measurement.yml` run that merged this exact head into `main` or into an ancestor of it
 * that `main` has not crossed since. Otherwise deliver refuses, and when no measurement of the
 * exact pair is pending or final it throws `LedgerMeasurementDispatchRequired` so the coordinator
 * dispatches one under a token of its own.
 */
export function validateLintLedgerCrossing(
    pullRequest: { number: number; headRefOid: string },
    port: LedgerCrossingPort
): void {
    const head = pullRequest.headRefOid;
    const crossing = port.lintLedgerCrossing(head);
    if (crossing.paths.length === 0) {
        return;
    }
    const standing = ledgerMeasurementStanding(pullRequest.number, head, crossing.main, port);
    if (standing === undefined) {
        port.log(`PR #${pullRequest.number} lint-ledger crossing admitted by a successful ledger measurement`);
        return;
    }
    if (standing.kind === 'dispatched') {
        throw new LedgerMeasurementDispatchRequired(pullRequest.number, crossing, { head, main: crossing.main });
    }
    fail(lintLedgerCrossingRefusal(pullRequest.number, crossing, standing) ?? 'unreachable empty crossing');
}

/**
 * Only a fresh measurement of `pair` can admit the crossing. Deliver's own token never carries
 * actions write, so it stops here and `coordinateDelivery` dispatches under the dispatch mint.
 */
export class LedgerMeasurementDispatchRequired extends Error {
    readonly number: number;
    readonly crossing: LintLedgerCrossing;
    readonly pair: LedgerMeasurementPair;

    constructor(number: number, crossing: LintLedgerCrossing, pair: LedgerMeasurementPair) {
        super(
            lintLedgerCrossingRefusal(number, crossing, { kind: 'dispatched', url: undefined, ...pair }) ??
                'unreachable empty crossing'
        );
        this.name = 'LedgerMeasurementDispatchRequired';
        this.number = number;
        this.crossing = crossing;
        this.pair = pair;
    }
}

export const FORTY_HEX = /^[0-9a-f]{40}$/u;

/** The head a run measured, read from its fixed run-name; undefined unless it is exactly prefix + 40 hex. */
export function ledgerMeasurementRunHead(displayTitle: string): string | undefined {
    if (!displayTitle.startsWith(LEDGER_MEASUREMENT_RUN_NAME_PREFIX)) {
        return undefined;
    }
    const head = displayTitle.slice(LEDGER_MEASUREMENT_RUN_NAME_PREFIX.length);
    return FORTY_HEX.test(head) ? head : undefined;
}

/**
 * A run of this head ran on the pair branch of the main it measured: a run on `main`, or on a branch
 * naming another head or another main, never measured this pair.
 */
function measuresHead(run: LedgerMeasurementRun, head: string): boolean {
    return (
        run.path === LEDGER_MEASUREMENT_WORKFLOW_PATH &&
        run.event === 'workflow_dispatch' &&
        FORTY_HEX.test(run.headSha) &&
        run.headBranch === `${LEDGER_MEASUREMENT_BRANCH_PREFIX}${head}/${run.headSha}` &&
        ledgerMeasurementRunHead(run.displayTitle) === head
    );
}

function newestFirst(runs: LedgerMeasurementRun[]): LedgerMeasurementRun[] {
    return runs.toSorted((left, right) => right.runNumber - left.runNumber);
}

/** The runs of this head in one listing, refused when GitHub's listing is inconsistent. */
function headMeasurementRuns(number: number, head: string, listed: LedgerMeasurementRun[]): LedgerMeasurementRun[] {
    if (new Set(listed.map((run) => run.id)).size !== listed.length) {
        fail(`PR #${number} ledger measurement listing repeats a run id`);
    }
    const runs = listed.filter((run) => measuresHead(run, head));
    if (new Set(runs.map((run) => run.runNumber)).size !== runs.length) {
        fail(`PR #${number} ledger measurements of head ${head} share a run number`);
    }
    return runs;
}

/**
 * Every run of one pair, read from its own branch with no time bound: a pair's verdict is final, so
 * a failure or rerun of any age must still refuse it.
 */
function pairMeasurementRuns(
    number: number,
    pair: LedgerMeasurementPair,
    port: LedgerMeasurementReadPort
): LedgerMeasurementRun[] {
    return headMeasurementRuns(number, pair.head, port.ledgerMeasurementPairRuns(pair)).filter(
        (run) => run.headSha === pair.main
    );
}

/**
 * The run that settled a pair against admission for good: a rerun, because deliver never reruns
 * and a later attempt can only retire an earlier verdict, or a first attempt that failed, because a
 * failure is a verdict and a later run of the pair never retires it.
 */
function finalRefusal(runs: LedgerMeasurementRun[]): { run: LedgerMeasurementRun; reason: string } | undefined {
    for (const run of newestFirst(runs)) {
        if (run.runAttempt !== 1) {
            return { run, reason: `was rerun (attempt ${run.runAttempt}); a rerun never retires a measurement` };
        }
        if (run.conclusion === 'failure') {
            return { run, reason: 'concluded failure' };
        }
    }
    return undefined;
}

/**
 * Whether a completed first attempt carries a success verdict. Every other outcome — cancelled,
 * timed out, skipped, a success whose measurement job did not succeed — measured nothing, so it
 * neither admits nor blocks a fresh dispatch of the pair.
 */
function succeeded(run: LedgerMeasurementRun, port: LedgerMeasurementReadPort): boolean {
    if (run.runAttempt !== 1 || run.conclusion !== 'success') {
        return false;
    }
    const evidence = port.ledgerMeasurementJobs(run);
    if (evidence.appNodeId !== GITHUB_ACTIONS_APP_NODE_ID) {
        return false;
    }
    const jobs = evidence.jobs.filter((job) => job.name === LEDGER_MEASUREMENT_JOB_NAME);
    return jobs.length === 1 && jobs[0]?.conclusion === 'success';
}

/** Whether a success on an older main still holds for `main`: nothing it measured moved since. */
function holdsOnMain(measuredMain: string, head: string, main: string, port: LedgerMeasurementReadPort): boolean {
    const since = port.lintLedgerCrossingSince(measuredMain, main, head);
    return since.ancestor && !since.transitiveBaselineChanged && since.paths.length === 0;
}

/** Whether a pair has no final refusal and a successful first attempt. */
function pairSucceeded(runs: LedgerMeasurementRun[], port: LedgerMeasurementReadPort): boolean {
    return finalRefusal(runs) === undefined && runs.some((run) => succeeded(run, port));
}

/**
 * The older mains a recent run measured this head on, newest first. The window only finds
 * candidates: missing one withholds an admission and never grants one.
 */
function olderMeasuredMains(number: number, head: string, main: string, port: LedgerMeasurementReadPort): string[] {
    const recent = headMeasurementRuns(number, head, port.ledgerMeasurementRuns());
    const mains = new Set(newestFirst(recent).map((run) => run.headSha));
    mains.delete(main);
    return [...mains];
}

/** Where the measurement for this head stands against `main`, or undefined when one admits it. */
function ledgerMeasurementStanding(
    number: number,
    head: string,
    main: string,
    port: LedgerMeasurementReadPort
): LedgerMeasurementStanding | undefined {
    if (!FORTY_HEX.test(head)) {
        fail(`PR #${number} head ${head} is not a full commit id`);
    }
    const live = headMeasurementRuns(number, head, port.liveLedgerMeasurementRuns());
    const exactPair = pairMeasurementRuns(number, { head, main }, port);
    const pending = newestFirst([...live, ...exactPair]).find((run) => run.status !== 'completed');
    if (pending !== undefined) {
        return { kind: 'pending', url: pending.htmlUrl, head, main: pending.headSha, status: pending.status };
    }
    const refusal = finalRefusal(exactPair);
    if (refusal !== undefined) {
        return { kind: 'refused', url: refusal.run.htmlUrl, head, main, reason: refusal.reason };
    }
    if (exactPair.some((run) => succeeded(run, port))) {
        return undefined;
    }
    const admitting = olderMeasuredMains(number, head, main, port).find(
        (measured) =>
            pairSucceeded(pairMeasurementRuns(number, { head, main: measured }, port), port) &&
            holdsOnMain(measured, head, main, port)
    );
    return admitting === undefined ? { kind: 'dispatched', url: undefined, head, main } : undefined;
}

/**
 * Removes a head's measurement branches whose runs are no longer queued or in progress, except
 * `keep`. Only names of exactly `ledger-measurement/<head>/<main>` are ever deleted.
 */
function deleteSettledHeadRefs(
    head: string,
    refs: LedgerMeasurementRef[],
    port: LedgerMeasurementRefPort,
    keep: string | undefined
): void {
    const live = new Set(port.liveLedgerMeasurementRuns().map((run) => run.headBranch));
    for (const { ref } of refs) {
        const pair = ledgerMeasurementRefPair(ref);
        if (pair?.head !== head || ref === keep || live.has(ref.slice('refs/heads/'.length))) {
            continue;
        }
        port.deleteRef(ref);
        port.log(`deleted settled ledger measurement branch ${ref.slice('refs/heads/'.length)}`);
    }
}

/**
 * Dispatches the measurement of `pair` on its own branch, which points at the measured main. The
 * branch is created only at a main the fetched `origin/main` contains, reused only when it already
 * points there, and never moved; nothing is dispatched unless it stands at the measured main.
 */
export function dispatchLedgerMeasurementOnPairBranch(
    pair: LedgerMeasurementPair,
    port: LedgerMeasurementRefPort
): { url: string | undefined } {
    const branch = ledgerMeasurementBranch(pair);
    const ref = `refs/heads/${branch}`;
    if (!port.mainContains(pair.main)) {
        fail(`ledger measurement main ${pair.main} is not origin/main or an ancestor of it`);
    }
    const refs = port.headRefs(pair.head);
    const existing = refs.find((candidate) => candidate.ref === ref);
    if (existing !== undefined && existing.sha !== pair.main) {
        fail(
            `ledger measurement branch ${branch} points at ${existing.sha}, not main ${pair.main}; ` +
                'deliver never moves a measurement branch'
        );
    }
    deleteSettledHeadRefs(pair.head, refs, port, ref);
    if (existing === undefined) {
        port.createRef(ref, pair.main);
    }
    return port.dispatch(branch, pair.head);
}

/** After a merge, a delivered head's measurement branches are spent unless a run still needs one. */
export function sweepDeliveredLedgerMeasurementRefs(head: string, port: LedgerMeasurementRefPort): void {
    const refs = port.headRefs(head);
    if (refs.length > 0) {
        deleteSettledHeadRefs(head, refs, port, undefined);
    }
}

/** What the coordinator mints for a dispatch: only the actor and its disposable session are read. */
type LedgerDispatchAuthentication = { minted: { actorNodeId: string }; session: { dispose: () => void } };

/** The slice of the delivery coordinator's dependencies the dispatch and the sweep use. */
export type LedgerMeasurementCoordination<Authentication> = {
    authenticateAuthor: (primaryRoot: string, permissions: MintPermissions) => Promise<Authentication>;
    ledgerMeasurementRefPort?: (
        repository: string,
        authentication: Authentication,
        primaryRoot: string
    ) => LedgerMeasurementRefPort;
    reportCleanupFailure?: (message: string) => void;
};

/**
 * Dispatches the measurement deliver asked for under a token of its own, the only author token that
 * carries actions write, and refuses the delivery with where that measurement now stands.
 */
export async function dispatchRequiredLedgerMeasurement<Authentication extends LedgerDispatchAuthentication>(
    required: LedgerMeasurementDispatchRequired,
    repository: string,
    primaryRoot: string,
    dependencies: LedgerMeasurementCoordination<Authentication>
): Promise<never> {
    const refPort = dependencies.ledgerMeasurementRefPort;
    if (refPort === undefined) {
        throw required;
    }
    const dispatchAuth = await dependencies.authenticateAuthor(primaryRoot, DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS);
    try {
        if (!isAuthorBotNodeId(dispatchAuth.minted.actorNodeId)) {
            fail(`minted actor ${dispatchAuth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
        }
        const { url } = dispatchLedgerMeasurementOnPairBranch(
            required.pair,
            refPort(repository, dispatchAuth, primaryRoot)
        );
        fail(
            lintLedgerCrossingRefusal(required.number, required.crossing, {
                kind: 'dispatched',
                url,
                ...required.pair,
            }) ?? required.message
        );
    } finally {
        dispatchAuth.session.dispose();
    }
}

/** Best-effort like lane cleanup: a failed sweep leaves branches `branch:prune` removes later. */
export function sweepLedgerMeasurementRefsAfterDelivery<Authentication>(
    head: string,
    repository: string,
    authentication: Authentication,
    primaryRoot: string,
    dependencies: LedgerMeasurementCoordination<Authentication>
): void {
    const refPort = dependencies.ledgerMeasurementRefPort;
    if (refPort === undefined) {
        return;
    }
    try {
        sweepDeliveredLedgerMeasurementRefs(head, refPort(repository, authentication, primaryRoot));
    } catch (error) {
        const firstLine = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
        dependencies.reportCleanupFailure?.(
            `Delivery completed; the ledger measurement branch sweep failed: ${firstLine}`
        );
    }
}
