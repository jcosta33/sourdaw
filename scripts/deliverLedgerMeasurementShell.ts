import {
    isNullableString,
    isPositiveInteger,
    isRecord,
    readCountedRestItems,
    type RestCapture,
} from './deliverGithubRest.ts';
import {
    FORTY_HEX,
    type LedgerMeasurementJobs,
    type LedgerMeasurementReadPort,
    type LedgerMeasurementRef,
    type LedgerMeasurementRefPort,
    type LedgerMeasurementRun,
} from './deliverLedgerMeasurement.ts';
import { parseJson, REQUIRED_BASE_BRANCH } from './githubAppIdentity.ts';
import {
    LEDGER_MEASUREMENT_BRANCH_PREFIX,
    LEDGER_MEASUREMENT_LIVE_RUN_STATUSES,
    LEDGER_MEASUREMENT_WORKFLOW_PATH,
    ledgerMeasurementBranch,
    ledgerMeasurementRefPair,
    readLintLedgerCrossingSinceMeasuredMain,
    type LedgerMeasurementPair,
} from './lintLedgerCrossing.ts';
import { fail } from './prContract.ts';

/**
 * How far back deliver looks for older mains a head was measured on. The window only finds
 * candidates for admission: each candidate's verdict, like the exact pair's and every live run, is
 * read by a listing with no time bound, so a run outside the window can withhold an admission but
 * never grant one or let a settled pair be dispatched again. It keeps this listing under GitHub's
 * 1,000-result cap; a listing that reaches the cap is refused as incomplete.
 */
const LEDGER_MEASUREMENT_LISTING_DAYS = 14;
const LEDGER_MEASUREMENT_WORKFLOW_ID = LEDGER_MEASUREMENT_WORKFLOW_PATH.slice('.github/workflows/'.length);

function readRecentLedgerMeasurementRuns(repository: string, shell: RestCapture): LedgerMeasurementRun[] {
    const since = new Date(Date.now() - LEDGER_MEASUREMENT_LISTING_DAYS * 86_400_000).toISOString().slice(0, 10);
    return readLedgerMeasurementRuns(
        repository,
        `created=${encodeURIComponent(`>=${since}`)}`,
        'recent ledger measurement runs',
        shell
    );
}

function readLedgerMeasurementPairRuns(
    repository: string,
    pair: LedgerMeasurementPair,
    shell: RestCapture
): LedgerMeasurementRun[] {
    const branch = ledgerMeasurementBranch(pair);
    return readLedgerMeasurementRuns(
        repository,
        `branch=${encodeURIComponent(branch)}`,
        `ledger measurement runs on ${branch}`,
        shell
    );
}

/**
 * Every live status read in lifecycle order, so a run that advances during the read is met again in
 * a later status rather than skipped; one met twice is kept once, at its later status.
 */
function readLiveLedgerMeasurementRuns(repository: string, shell: RestCapture): LedgerMeasurementRun[] {
    const runs = new Map<number, LedgerMeasurementRun>();
    for (const status of LEDGER_MEASUREMENT_LIVE_RUN_STATUSES) {
        for (const run of readLedgerMeasurementRuns(
            repository,
            `status=${status}`,
            `${status} ledger measurement runs`,
            shell
        )) {
            runs.set(run.id, run);
        }
    }
    return [...runs.values()];
}

function readLedgerMeasurementRuns(
    repository: string,
    filter: string,
    label: string,
    shell: RestCapture
): LedgerMeasurementRun[] {
    return readCountedRestItems(
        shell,
        `repos/${repository}/actions/workflows/${LEDGER_MEASUREMENT_WORKFLOW_ID}/runs?event=workflow_dispatch` +
            `&${filter}&per_page=100`,
        'workflow_runs',
        label
    ).map((run) => {
        if (
            !isPositiveInteger(run.id) ||
            !isPositiveInteger(run.run_number) ||
            !isPositiveInteger(run.run_attempt) ||
            !isPositiveInteger(run.check_suite_id) ||
            typeof run.path !== 'string' ||
            typeof run.event !== 'string' ||
            !isNullableString(run.head_branch) ||
            typeof run.head_sha !== 'string' ||
            typeof run.display_title !== 'string' ||
            typeof run.status !== 'string' ||
            !isNullableString(run.conclusion) ||
            typeof run.html_url !== 'string'
        ) {
            fail(`${label} are unreadable`);
        }
        return {
            id: run.id,
            runNumber: run.run_number,
            runAttempt: run.run_attempt,
            path: run.path,
            event: run.event,
            headBranch: run.head_branch,
            headSha: run.head_sha,
            displayTitle: run.display_title,
            status: run.status,
            conclusion: run.conclusion,
            htmlUrl: run.html_url,
            checkSuiteId: run.check_suite_id,
        };
    });
}

function readLedgerMeasurementJobs(
    repository: string,
    run: Pick<LedgerMeasurementRun, 'id' | 'runAttempt' | 'checkSuiteId'>,
    shell: RestCapture
): LedgerMeasurementJobs {
    const label = `ledger measurement run ${run.id} attempt ${run.runAttempt}`;
    const suite = parseJson<unknown>(
        shell.capture('gh', ['api', `repos/${repository}/check-suites/${run.checkSuiteId}`]),
        `${label} check suite`
    );
    const app = isRecord(suite) && isRecord(suite.app) ? suite.app : undefined;
    const jobs = readCountedRestItems(
        shell,
        `repos/${repository}/actions/runs/${run.id}/attempts/${run.runAttempt}/jobs?per_page=100`,
        'jobs',
        `${label} jobs`
    ).map((job) => {
        if (typeof job.name !== 'string' || !isNullableString(job.conclusion)) {
            fail(`${label} jobs are unreadable`);
        }
        return { name: job.name, conclusion: job.conclusion };
    });
    return { appNodeId: typeof app?.node_id === 'string' ? app.node_id : null, jobs };
}

function dispatchLedgerMeasurement(
    repository: string,
    branch: string,
    head: string,
    shell: RestCapture
): { url: string | undefined } {
    const pair = ledgerMeasurementRefPair(`refs/heads/${branch}`);
    if (pair?.head !== head) {
        fail(`ledger measurement branch ${branch} is not the pair branch of head ${head}`);
    }
    const response = shell.capture('gh', [
        'api',
        '--method',
        'POST',
        `repos/${repository}/actions/workflows/${LEDGER_MEASUREMENT_WORKFLOW_ID}/dispatches`,
        '-f',
        `ref=${branch}`,
        '-f',
        `inputs[head]=${head}`,
        '-F',
        'return_run_details=true',
    ]);
    if (response.trim() === '') {
        return { url: undefined };
    }
    const details = parseJson<unknown>(response, 'ledger measurement dispatch');
    const url = isRecord(details) ? details.html_url : undefined;
    const runs = `https://github.com/${repository}/actions/runs/`;
    return { url: typeof url === 'string' && url.startsWith(runs) ? url : undefined };
}

function requireLedgerMeasurementRef(ref: string): void {
    if (ledgerMeasurementRefPair(ref) === undefined) {
        fail(`${ref} is not refs/heads/ledger-measurement/<head>/<main> of full commit ids`);
    }
}

function readLedgerMeasurementHeadRefs(repository: string, head: string, shell: RestCapture): LedgerMeasurementRef[] {
    if (!FORTY_HEX.test(head)) {
        fail(`ledger measurement head ${head} is not a full commit id`);
    }
    const label = `ledger measurement branches of head ${head}`;
    const listed = parseJson<unknown>(
        shell.capture('gh', [
            'api',
            '--paginate',
            '--slurp',
            `repos/${repository}/git/matching-refs/heads/${LEDGER_MEASUREMENT_BRANCH_PREFIX}${head}/`,
        ]),
        label
    );
    if (!Array.isArray(listed) || !listed.every(Array.isArray)) {
        fail(`${label} are unreadable`);
    }
    return listed.flat().map((entry: unknown) => {
        const object = isRecord(entry) && isRecord(entry.object) ? entry.object : undefined;
        if (!isRecord(entry) || typeof entry.ref !== 'string' || typeof object?.sha !== 'string') {
            fail(`${label} are unreadable`);
        }
        return { ref: entry.ref, sha: object.sha };
    });
}

/**
 * Creates a measurement branch without `force`: GitHub refuses to create a ref that already
 * exists, and deliver never sends the update that would move one.
 */
function createLedgerMeasurementRef(repository: string, ref: string, sha: string, shell: RestCapture): void {
    requireLedgerMeasurementRef(ref);
    if (ledgerMeasurementRefPair(ref)?.main !== sha) {
        fail(`ledger measurement branch ${ref} must be created at the main it names, not ${sha}`);
    }
    shell.capture('gh', [
        'api',
        '--method',
        'POST',
        `repos/${repository}/git/refs`,
        '-f',
        `ref=${ref}`,
        '-f',
        `sha=${sha}`,
    ]);
}

function deleteLedgerMeasurementRef(repository: string, ref: string, shell: RestCapture): void {
    requireLedgerMeasurementRef(ref);
    shell.capture('gh', ['api', '--method', 'DELETE', `repos/${repository}/git/${ref}`]);
}

function originMainContains(sha: string, shell: RestCapture): boolean {
    if (!FORTY_HEX.test(sha)) {
        return false;
    }
    try {
        shell.capture('git', [
            'merge-base',
            '--is-ancestor',
            '--end-of-options',
            sha,
            `refs/remotes/origin/${REQUIRED_BASE_BRANCH}`,
        ]);
        return true;
    } catch {
        return false;
    }
}

export function ledgerMeasurementRefShellPort(
    repository: string,
    shell: RestCapture,
    log: (message: string) => void = (message) => console.log(message)
): LedgerMeasurementRefPort {
    return {
        headRefs: (head) => readLedgerMeasurementHeadRefs(repository, head, shell),
        liveLedgerMeasurementRuns: () => readLiveLedgerMeasurementRuns(repository, shell),
        mainContains: (sha) => originMainContains(sha, shell),
        createRef: (ref, sha) => createLedgerMeasurementRef(repository, ref, sha, shell),
        deleteRef: (ref) => deleteLedgerMeasurementRef(repository, ref, shell),
        dispatch: (branch, head) => dispatchLedgerMeasurement(repository, branch, head, shell),
        log,
    };
}

export function ledgerMeasurementReadShellPort(repository: string, shell: RestCapture): LedgerMeasurementReadPort {
    return {
        lintLedgerCrossingSince: (measuredMain, main, headRefOid) =>
            readLintLedgerCrossingSinceMeasuredMain(
                (args) => shell.capture('git', args, { trim: false }),
                measuredMain,
                main,
                headRefOid
            ),
        ledgerMeasurementRuns: () => readRecentLedgerMeasurementRuns(repository, shell),
        ledgerMeasurementPairRuns: (pair) => readLedgerMeasurementPairRuns(repository, pair, shell),
        liveLedgerMeasurementRuns: () => readLiveLedgerMeasurementRuns(repository, shell),
        ledgerMeasurementJobs: (run) => readLedgerMeasurementJobs(repository, run, shell),
    };
}
