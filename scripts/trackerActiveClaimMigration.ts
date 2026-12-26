import { activeClaimTokens, readSettledTimeline, type Gh } from './claimTrackerIssue.ts';
import { REQUIRED_REPOSITORY, parseGraphqlResponse } from './githubAppIdentity.ts';
import { readIssueNativeState, setIssueStatus } from './issueStatus.ts';
import { fail } from './prContract.ts';
import {
    classifyTrackerStatusIssue,
    sameLabelSet,
    trackerMigrationPlanSummaryLines,
    type TrackerMigrationPlan,
    type TrackerMigrationRow,
    type TrackerMigrationWrite,
} from './trackerStatusMigration.ts';
import {
    readTrackerStatusMigrationPlan,
    verifyAppliedRow,
    type TrackerMigrationApplyResult,
    type TrackerMigrationAppliedRow,
    type TrackerMigrationChangedRow,
    type TrackerMigrationFailedRow,
} from './trackerStatusMigrationGh.ts';

export type TrackerActiveClaimCandidate = {
    row: TrackerMigrationRow;
    target: 'In progress' | 'In review';
    linkedReadyPullRequests: number[];
};

const ACTIVE_CLAIM_LINKED_PULL_REQUESTS_QUERY =
    'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){' +
    'timelineItems(itemTypes:[CROSS_REFERENCED_EVENT],first:100){totalCount pageInfo{hasNextPage} ' +
    'nodes{... on CrossReferencedEvent{willCloseTarget source{__typename ... on PullRequest{number state isDraft}}}}}}}}';

export function activeClaimLinkedPullRequestsQueryArgs(issue: number): string[] {
    const [owner, name] = REQUIRED_REPOSITORY.split('/');
    if (owner === undefined || name === undefined) {
        return fail('invalid GitHub repository');
    }
    return [
        'api',
        'graphql',
        '-f',
        `query=${ACTIVE_CLAIM_LINKED_PULL_REQUESTS_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${issue}`,
    ];
}

function migrationRecord(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return fail(`${label} returned malformed data`);
    }
    return value as Record<string, unknown>;
}

/**
 * Reads the open, non-draft pull requests that GitHub treats as linked because they will close
 * this issue. A ready linked PR is the one condition that raises a repaired active claim to In review.
 */
export function readOpenReadyLinkedPullRequests(issue: number, gh: Gh): number[] {
    const label = `issue #${issue} linked pull requests`;
    const response = parseGraphqlResponse<unknown>(gh(activeClaimLinkedPullRequestsQueryArgs(issue)), label);
    const data = migrationRecord(migrationRecord(response, label).data, label);
    const repository = migrationRecord(data.repository, label);
    const issueNode = migrationRecord(repository.issue, label);
    const timeline = migrationRecord(issueNode.timelineItems, label);
    const nodes = timeline.nodes;
    const totalCount = timeline.totalCount;
    if (!Array.isArray(nodes) || typeof totalCount !== 'number' || !Number.isSafeInteger(totalCount)) {
        return fail(`${label} returned malformed data`);
    }
    if (totalCount !== nodes.length) {
        return fail(`${label} returned an incomplete timeline (${nodes.length} of ${totalCount} events)`);
    }
    const pageInfo = migrationRecord(timeline.pageInfo, label);
    if (pageInfo.hasNextPage !== false) {
        return fail(`${label} returned more than one page; refusing an incomplete linked-PR read`);
    }
    const ready = new Set<number>();
    for (const nodeValue of nodes) {
        const node = migrationRecord(nodeValue, label);
        if (typeof node.willCloseTarget !== 'boolean') {
            return fail(`${label} returned malformed data`);
        }
        if (!node.willCloseTarget) {
            continue;
        }
        const source = migrationRecord(node.source, label);
        if (source.__typename !== 'PullRequest') {
            return fail(`${label} returned a closing reference that is not a pull request`);
        }
        if (
            typeof source.number !== 'number' ||
            !Number.isSafeInteger(source.number) ||
            source.number <= 0 ||
            typeof source.state !== 'string' ||
            typeof source.isDraft !== 'boolean'
        ) {
            return fail(`${label} returned malformed data`);
        }
        if (source.state === 'OPEN' && !source.isDraft) {
            ready.add(source.number);
        }
    }
    return [...ready].sort((left, right) => left - right);
}

/**
 * Builds the separate, reviewed active-claim batch. A current-epoch claim must be exactly one token
 * and either have no native status, be Backlog (the two repairable states) or already be In progress /
 * In review. Any other active-claim state refuses the batch before a write.
 */
export function activeClaimRepairCandidates(plan: TrackerMigrationPlan, gh: Gh): TrackerActiveClaimCandidate[] {
    if (plan.ambiguousActiveClaims !== 0) {
        return fail(
            `active-claim batch refused: ${plan.ambiguousActiveClaims} issue(s) have an ambiguous current-epoch active claim`
        );
    }
    const candidates: TrackerActiveClaimCandidate[] = [];
    for (const row of plan.rows) {
        if (row.class !== 'active-claim') {
            continue;
        }
        if (row.activeClaimTokens !== 1) {
            return fail(
                `active-claim batch refused: issue #${row.number} has ${row.activeClaimTokens} active claim tokens; expected exactly one`
            );
        }
        if (
            row.nativeStatusKind === 'workflow' &&
            (row.nativeStatus === 'In progress' || row.nativeStatus === 'In review')
        ) {
            continue;
        }
        if (
            row.nativeStatusKind !== 'unset' &&
            !(row.nativeStatusKind === 'workflow' && row.nativeStatus === 'Backlog')
        ) {
            return fail(
                `active-claim batch refused: issue #${row.number} has unexpected native status ${row.nativeStatus}; expected unset or Backlog`
            );
        }
        const linkedReadyPullRequests = readOpenReadyLinkedPullRequests(row.number, gh);
        candidates.push({
            row,
            target: linkedReadyPullRequests.length > 0 ? 'In review' : 'In progress',
            linkedReadyPullRequests,
        });
    }
    return candidates;
}

/**
 * Applies only the reviewed active-claim status repairs. Each row is reread and reclassified before
 * its write, including a fresh linked-PR read for the target; a changed class, target or label set
 * is reported and skipped. No label, claim comment or project is touched.
 */
export function applyActiveClaimRepairs(
    candidates: readonly TrackerActiveClaimCandidate[],
    gh: Gh,
    log: (message: string) => void
): TrackerMigrationApplyResult {
    const applied: TrackerMigrationAppliedRow[] = [];
    const changed: TrackerMigrationChangedRow[] = [];
    const failed: TrackerMigrationFailedRow[] = [];
    for (const candidate of candidates) {
        const { row, target } = candidate;
        const writes: TrackerMigrationWrite[] = [{ kind: 'set-status', status: target }];
        try {
            const state = readIssueNativeState(row.number, gh);
            if (state.state !== 'OPEN') {
                changed.push({
                    number: row.number,
                    plannedClass: 'active-claim',
                    currentClass: 'active-claim',
                    detail: `issue is ${state.state}`,
                });
                continue;
            }
            const activeClaims = activeClaimTokens(readSettledTimeline(row.number, gh)).length;
            const current = classifyTrackerStatusIssue({
                number: row.number,
                labels: state.labels,
                status: state.status,
                activeClaimTokens: activeClaims,
            });
            if (
                current.class !== 'active-claim' ||
                current.activeClaimTokens !== row.activeClaimTokens ||
                current.nativeStatusKind !== row.nativeStatusKind ||
                current.nativeStatus !== row.nativeStatus ||
                !sameLabelSet(current.labels, row.labels)
            ) {
                changed.push({
                    number: row.number,
                    plannedClass: 'active-claim',
                    currentClass: current.class,
                    detail: current.detail ?? 'issue state changed since the active-claim plan',
                });
                continue;
            }
            const currentTarget =
                readOpenReadyLinkedPullRequests(row.number, gh).length > 0 ? 'In review' : 'In progress';
            if (currentTarget !== target) {
                changed.push({
                    number: row.number,
                    plannedClass: 'active-claim',
                    currentClass: current.class,
                    detail: `linked pull request state changed; planned target ${target} is now ${currentTarget}`,
                });
                continue;
            }
            setIssueStatus(gh, state, target);
            verifyAppliedRow({ ...row, target, writes }, readIssueNativeState(row.number, gh));
            applied.push({ number: row.number, class: 'active-claim', writes });
            log(`issue #${row.number}: applied active-claim -> ${target}`);
        } catch (error) {
            failed.push({ number: row.number, error: errorMessage(error), writes });
        }
    }
    const after = readTrackerStatusMigrationPlan(gh);
    const afterByNumber = new Map(after.rows.map((row) => [row.number, row]));
    const plannedByNumber = new Map(candidates.map((candidate) => [candidate.row.number, candidate]));
    for (const entry of applied) {
        const failure = activeClaimRepairedPostcondition(
            plannedByNumber.get(entry.number),
            afterByNumber.get(entry.number)
        );
        if (failure !== null) {
            failed.push({ number: entry.number, error: failure, writes: entry.writes });
        }
    }
    return { applied, changed, failed, after };
}

function logPlanSummary(human: (message: string) => void, plan: TrackerMigrationPlan, prefix = ''): void {
    for (const line of trackerMigrationPlanSummaryLines(plan)) {
        human(`${prefix}${line}`);
    }
}

function emitJson(writeStdout: (text: string) => void, report: unknown): void {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Verifies an active-claim status repair kept the claim, its labels and its planned target. */
export function activeClaimRepairedPostcondition(
    planned: TrackerActiveClaimCandidate | undefined,
    after: TrackerMigrationRow | undefined
): string | null {
    if (after === undefined) {
        return 'post-apply verification observed no row; expected active-claim';
    }
    if (after.class !== 'active-claim') {
        return `post-apply verification observed ${after.class}; expected active-claim`;
    }
    if (planned === undefined) {
        return 'post-apply verification has no planned active-claim row to compare';
    }
    if (after.nativeStatusKind !== 'workflow' || after.nativeStatus !== planned.target) {
        return `post-apply verification observed native status ${after.nativeStatus}; expected ${planned.target}`;
    }
    if (after.activeClaimTokens !== planned.row.activeClaimTokens) {
        return `post-apply verification observed ${after.activeClaimTokens} active claim token(s); expected ${planned.row.activeClaimTokens}`;
    }
    if (!sameLabelSet(after.labels, planned.row.labels)) {
        return 'post-apply verification observed changed labels; expected the pre-repair label set';
    }
    return null;
}

function logActiveClaimCandidates(
    human: (message: string) => void,
    candidates: readonly TrackerActiveClaimCandidate[]
): void {
    human(`active-claim repair candidates: ${candidates.length}`);
    for (const candidate of candidates) {
        const links =
            candidate.linkedReadyPullRequests.length === 0
                ? ''
                : ` (ready linked PR ${candidate.linkedReadyPullRequests.map((number) => `#${number}`).join(', ')})`;
        human(`  #${candidate.row.number}: ${candidate.row.nativeStatus} -> ${candidate.target}${links}`);
    }
}

export type ActiveClaimBatchOptions = {
    apply: boolean;
    json: boolean;
    only?: number;
};

export function runActiveClaimBatch(
    options: ActiveClaimBatchOptions,
    before: TrackerMigrationPlan,
    gh: Gh,
    human: (message: string) => void,
    writeStdout: (text: string) => void
): number {
    const candidates = activeClaimRepairCandidates(before, gh);
    if (!options.apply) {
        human('issue:migrate-status: active-claim dry-run (read-only)');
        logPlanSummary(human, before);
        logActiveClaimCandidates(human, candidates);
        if (options.json) {
            emitJson(writeStdout, {
                command: 'issue:migrate-status',
                mode: 'dry-run',
                ...before,
                activeClaimCandidates: candidates,
            });
        }
        return 0;
    }
    let selected = candidates;
    if (options.only !== undefined) {
        selected = candidates.filter((candidate) => candidate.row.number === options.only);
        if (selected.length === 0) {
            fail(`--only issue #${options.only} is not an eligible active-claim status repair`);
        }
    }
    human('issue:migrate-status: active-claim apply');
    human('before:');
    logPlanSummary(human, before, '  ');
    logActiveClaimCandidates(human, candidates);
    const result = applyActiveClaimRepairs(selected, gh, human);
    human(
        `applied active-claim repairs: ${result.applied.length}; changed before write: ${result.changed.length}; failed: ${result.failed.length}`
    );
    if (options.json) {
        const report: Record<string, unknown> = {
            command: 'issue:migrate-status',
            mode: 'apply-active-claims',
            before,
            activeClaimCandidates: candidates,
            activeClaimApplied: {
                resolved: result.applied.length,
                applied: result.applied,
                changed: result.changed,
                failed: result.failed,
            },
            after: result.after,
        };
        if (options.only !== undefined) {
            report.only = options.only;
        }
        emitJson(writeStdout, report);
    }
    return result.failed.length > 0 || result.changed.length > 0 ? 1 : 0;
}
