import { activeClaimTokens, readSettledTimeline, type Gh } from './claimTrackerIssue.ts';
import { REQUIRED_REPOSITORY, parseGraphqlResponse } from './githubAppIdentity.ts';
import {
    readIssueNativeState,
    setIssueStatus,
    WORKFLOW_STATUS_DEFINITIONS,
    type IssueNativeState,
    type IssueNativeStatus,
    type WorkflowStatusName,
} from './issueStatus.ts';
import { fail } from './prContract.ts';
import {
    classifyTrackerStatusIssue,
    conflictAppliedPostcondition,
    isReadyConflictCandidate,
    ordinaryAppliedPostcondition,
    type TrackerMigrationRow,
    type TrackerMigrationWrite,
} from './trackerStatusMigration.ts';
import {
    issueAddLabelsArgs,
    readRepositoryLabelNames,
    verifyAppliedRow,
    type TrackerMigrationAppliedRow,
    type TrackerMigrationChangedRow,
    type TrackerMigrationFailedRow,
} from './trackerStatusMigrationGh.ts';

export type ResumeApplyScope = 'ordinary' | 'conflicts';

export type ResumeApplyOptions = {
    apply: boolean;
    json: boolean;
    resolveReadyConflicts?: boolean;
    resumeApply?: ResumeApplyScope;
    limit?: number;
};

type ResumeApplyReport = {
    command: 'issue:migrate-status';
    mode: 'resume-apply';
    scope: ResumeApplyScope;
    limit: number;
    openIssues: number;
    candidateCount: number;
    examined: number;
    applied: TrackerMigrationAppliedRow[];
    changed: TrackerMigrationChangedRow[];
    failed: TrackerMigrationFailedRow[];
    stopped: ResumeApplyStopped | null;
};

type ResumeApplyStopped = {
    number: number | null;
    phase: 'metadata' | 'preflight' | 'recheck' | 'write' | 'readback' | 'postcondition';
    error: string;
    writes: TrackerMigrationWrite[];
};

type ResumeApplied = {
    before: TrackerMigrationRow;
    applied: TrackerMigrationAppliedRow;
};

type ResumeMetadata = {
    number: number;
    labels: string[];
    status: IssueNativeStatus;
};

type MetadataPage = {
    totalCount: number;
    hasNextPage: boolean;
    endCursor: string | null;
    rows: ResumeMetadata[];
};

const METADATA_PAGE_SIZE = 100;
const RESUME_METADATA_QUERY =
    'query($owner:String!,$name:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){' +
    'issues(states:[OPEN],first:$first,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){' +
    'totalCount pageInfo{hasNextPage endCursor} nodes{number state ' +
    'status{name category{key state}} labels(first:100){totalCount nodes{name}}}}}}';
const CONFLICT_WRITES: TrackerMigrationWrite[] = [{ kind: 'set-status', status: 'Todo' }];

function record(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return fail(`${label} returned malformed data`);
    }
    return value as Record<string, unknown>;
}

function metadataText(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.length === 0) {
        return fail(`${label} returned malformed data`);
    }
    return value;
}

function metadataNumber(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        return fail(`${label} returned malformed data`);
    }
    return value;
}

function metadataStatus(value: unknown): IssueNativeStatus {
    if (value === null) {
        return { kind: 'unset' };
    }
    const status = record(value, 'resume issue metadata status');
    const name = metadataText(status.name, 'resume issue metadata status');
    if (WORKFLOW_STATUS_DEFINITIONS.some((definition) => definition.name === name)) {
        return { kind: 'workflow', name: name as WorkflowStatusName, id: 'metadata' };
    }
    return { kind: 'unrecognized', name, id: 'metadata' };
}

function metadataRows(nodes: unknown): ResumeMetadata[] {
    if (!Array.isArray(nodes)) {
        return fail('resume issue metadata returned malformed nodes');
    }
    return nodes.map((nodeValue) => {
        const node = record(nodeValue, 'resume issue metadata');
        const number = metadataNumber(node.number, 'resume issue metadata number');
        if (node.state !== 'OPEN') {
            return fail(`resume issue metadata returned non-open issue #${number}`);
        }
        const labelsConnection = record(node.labels, 'resume issue metadata labels');
        const labelNodes = labelsConnection.nodes;
        if (
            !Array.isArray(labelNodes) ||
            metadataNumber(labelsConnection.totalCount, 'resume issue metadata labels') !== labelNodes.length
        ) {
            return fail('resume issue metadata returned malformed labels');
        }
        const labels = labelNodes.map((labelValue) => {
            const label = record(labelValue, 'resume issue metadata label');
            return metadataText(label.name, 'resume issue metadata label');
        });
        return { number, labels, status: metadataStatus(node.status) };
    });
}

function parseMetadataPage(value: string): MetadataPage {
    const response = parseGraphqlResponse<unknown>(value, 'resume issue metadata');
    const data = record(response, 'resume issue metadata');
    const repository = record(data.data, 'resume issue metadata');
    const issues = record(repository.repository, 'resume issue metadata');
    const connection = record(issues.issues, 'resume issue metadata');
    const pageInfo = record(connection.pageInfo, 'resume issue metadata pageInfo');
    if (typeof pageInfo.hasNextPage !== 'boolean') {
        return fail('resume issue metadata returned malformed pageInfo');
    }
    let endCursor: string | null = null;
    if (pageInfo.hasNextPage) {
        endCursor = metadataText(pageInfo.endCursor, 'resume issue metadata endCursor');
    } else if (pageInfo.endCursor !== null && pageInfo.endCursor !== undefined) {
        endCursor = metadataText(pageInfo.endCursor, 'resume issue metadata endCursor');
    }
    const totalCount = metadataNumber(connection.totalCount, 'resume issue metadata totalCount');
    return {
        totalCount,
        hasNextPage: pageInfo.hasNextPage,
        endCursor,
        rows: metadataRows(connection.nodes),
    };
}

export function resumeMetadataQueryArgs(after: string | null): string[] {
    const [owner, name] = REQUIRED_REPOSITORY.split('/');
    if (owner === undefined || name === undefined) {
        return fail('invalid GitHub repository');
    }
    const args = [
        'api',
        'graphql',
        '-f',
        `query=${RESUME_METADATA_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `first=${METADATA_PAGE_SIZE}`,
    ];
    if (after !== null) {
        args.push('-f', `after=${after}`);
    }
    return args;
}

function readResumeMetadata(gh: Gh): ResumeMetadata[] {
    const all: ResumeMetadata[] = [];
    let totalCount: number | undefined;
    let after: string | null = null;
    let seenCursor = new Set<string>();
    for (;;) {
        const page = parseMetadataPage(gh(resumeMetadataQueryArgs(after)));
        if (totalCount === undefined) {
            totalCount = page.totalCount;
        } else if (page.totalCount !== totalCount) {
            return fail('resume issue metadata totalCount changed between pages');
        }
        all.push(...page.rows);
        if (!page.hasNextPage) {
            break;
        }
        if (page.endCursor === null || page.endCursor === '') {
            return fail('resume issue metadata reported another page without an end cursor');
        }
        if (seenCursor.has(page.endCursor)) {
            return fail('resume issue metadata repeated an end cursor');
        }
        seenCursor = seenCursor.add(page.endCursor);
        after = page.endCursor;
    }
    if (all.length !== totalCount) {
        return fail(`resume issue metadata returned ${all.length} issues but totalCount is ${String(totalCount)}`);
    }
    return all;
}

function isPotentialCandidate(scope: ResumeApplyScope, row: TrackerMigrationRow): boolean {
    return scope === 'conflicts' ? isReadyConflictCandidate(row) : row.writes.length > 0;
}

function provisionalRows(metadata: readonly ResumeMetadata[]): TrackerMigrationRow[] {
    return metadata.map((entry) =>
        classifyTrackerStatusIssue({
            number: entry.number,
            labels: entry.labels,
            status: entry.status,
            activeClaimTokens: 0,
        })
    );
}

function isThrottleError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return (
        /\bHTTP (403|429)\b/i.test(message) ||
        /\brate limit\b/i.test(message) ||
        /\bsecondary rate limit\b/i.test(message)
    );
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function emitReport(writeStdout: (text: string) => void, report: ResumeApplyReport): void {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
}

function eligibleWrites(scope: ResumeApplyScope, row: TrackerMigrationRow): TrackerMigrationWrite[] {
    return scope === 'conflicts' ? CONFLICT_WRITES : row.writes;
}

function isEligible(scope: ResumeApplyScope, row: TrackerMigrationRow): boolean {
    return scope === 'conflicts' ? isReadyConflictCandidate(row) : row.writes.length > 0;
}

function assertResumePlainLabels(gh: Gh): void {
    const knownLabels = readRepositoryLabelNames(gh);
    const missingLabels = ['tracking', 'needs-evidence'].filter((label) => !knownLabels.has(label));
    if (missingLabels.length > 0) {
        fail(`missing required plain label(s): ${missingLabels.join(', ')}`);
    }
}

function changedOf(
    planned: TrackerMigrationRow,
    current: TrackerMigrationRow | undefined,
    detail: string
): TrackerMigrationChangedRow {
    return {
        number: planned.number,
        plannedClass: planned.class,
        currentClass: current?.class ?? planned.class,
        detail: current?.detail ?? detail,
    };
}

type ResumeRunState = {
    applied: ResumeApplied[];
    changed: TrackerMigrationChangedRow[];
    failed: TrackerMigrationFailedRow[];
    stopped: ResumeApplyStopped | null;
};

function applyOneCandidate(
    planned: TrackerMigrationRow,
    scope: ResumeApplyScope,
    gh: Gh,
    log: (message: string) => void,
    state: ResumeRunState
): void {
    let phase: ResumeApplyStopped['phase'] = 'recheck';
    let writes: TrackerMigrationWrite[] = [];
    try {
        const issueState: IssueNativeState = readIssueNativeState(planned.number, gh);
        if (issueState.state !== 'OPEN') {
            state.changed.push(changedOf(planned, undefined, `issue is ${issueState.state}`));
            return;
        }
        phase = 'recheck';
        const activeClaims = activeClaimTokens(readSettledTimeline(planned.number, gh)).length;
        const current = classifyTrackerStatusIssue({
            number: planned.number,
            labels: issueState.labels,
            status: issueState.status,
            activeClaimTokens: activeClaims,
        });
        if (!isEligible(scope, current)) {
            state.changed.push(changedOf(planned, current, current.detail ?? 'issue state changed since metadata'));
            return;
        }
        writes = eligibleWrites(scope, current);
        phase = 'write';
        const setStatus = writes.find((write) => write.kind === 'set-status');
        if (setStatus !== undefined) {
            setIssueStatus(gh, issueState, setStatus.status);
        }
        const labelsToAdd = writes.flatMap((write) => (write.kind === 'add-label' ? [write.label] : []));
        if (labelsToAdd.length > 0) {
            gh(issueAddLabelsArgs(planned.number, labelsToAdd));
        }
        phase = 'readback';
        verifyAppliedRow(current, readIssueNativeState(planned.number, gh));
        const applied: TrackerMigrationAppliedRow = { number: planned.number, class: current.class, writes };
        state.applied.push({ before: current, applied });
        log(`issue #${planned.number}: applied ${current.class}`);
    } catch (error) {
        if (isThrottleError(error)) {
            state.stopped = { number: planned.number, phase, error: errorMessage(error), writes };
            return;
        }
        state.failed.push({ number: planned.number, error: errorMessage(error), writes });
    }
}

function verifyApplied(
    applied: readonly ResumeApplied[],
    scope: ResumeApplyScope,
    gh: Gh,
    state: ResumeRunState
): void {
    for (const entry of applied) {
        let phase: ResumeApplyStopped['phase'] = 'postcondition';
        try {
            const issueState = readIssueNativeState(entry.applied.number, gh);
            let after: TrackerMigrationRow | undefined;
            if (issueState.state === 'OPEN') {
                const activeClaims = activeClaimTokens(readSettledTimeline(entry.applied.number, gh)).length;
                after = classifyTrackerStatusIssue({
                    number: entry.applied.number,
                    labels: issueState.labels,
                    status: issueState.status,
                    activeClaimTokens: activeClaims,
                });
            }
            let failure: string | null;
            if (scope === 'conflicts') {
                failure = conflictAppliedPostcondition(after);
            } else {
                failure = ordinaryAppliedPostcondition(entry.before, after);
            }
            if (failure !== null) {
                state.failed.push({ number: entry.applied.number, error: failure, writes: entry.applied.writes });
            }
            phase = 'postcondition';
        } catch (error) {
            if (isThrottleError(error)) {
                state.stopped = {
                    number: entry.applied.number,
                    phase,
                    error: errorMessage(error),
                    writes: entry.applied.writes,
                };
                return;
            }
            state.failed.push({
                number: entry.applied.number,
                error: errorMessage(error),
                writes: entry.applied.writes,
            });
        }
    }
}

function emptyReport(scope: ResumeApplyScope, limit: number): ResumeApplyReport {
    return {
        command: 'issue:migrate-status',
        mode: 'resume-apply',
        scope,
        limit,
        openIssues: 0,
        candidateCount: 0,
        examined: 0,
        applied: [],
        changed: [],
        failed: [],
        stopped: null,
    };
}

function emitOutcome(
    report: ResumeApplyReport,
    options: ResumeApplyOptions,
    writeStdout: (text: string) => void
): number {
    const failed = report.failed.length > 0 || report.stopped !== null ? 1 : 0;
    if (options.json) {
        emitReport(writeStdout, report);
    }
    return failed;
}

function validateResumeOptions(options: ResumeApplyOptions): { scope: ResumeApplyScope; limit: number } {
    const scope = options.resumeApply;
    const limit = options.limit;
    if (scope === undefined) {
        return fail('--resume-apply requires a scope');
    }
    if (limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) {
        return fail('--limit requires a positive integer');
    }
    if (scope === 'conflicts' && options.resolveReadyConflicts !== true) {
        return fail('--resume-apply conflicts requires --resolve-ready-conflicts');
    }
    if (scope === 'ordinary' && options.resolveReadyConflicts === true) {
        return fail('--resume-apply ordinary cannot be combined with --resolve-ready-conflicts');
    }
    if (!options.apply) {
        return fail('--resume-apply requires --apply');
    }
    return { scope, limit };
}

export function runResumeApply(
    options: ResumeApplyOptions,
    gh: Gh,
    log: (message: string) => void,
    writeStdout: (text: string) => void
): number {
    const { scope, limit } = validateResumeOptions(options);
    const report = emptyReport(scope, limit);
    let metadata: ResumeMetadata[];
    try {
        metadata = readResumeMetadata(gh);
    } catch (error) {
        if (!isThrottleError(error)) {
            throw error;
        }
        report.stopped = { number: null, phase: 'metadata', error: errorMessage(error), writes: [] };
        return emitOutcome(report, options, writeStdout);
    }
    report.openIssues = metadata.length;
    const candidates = provisionalRows(metadata)
        .filter((row) => isPotentialCandidate(scope, row))
        .sort((left, right) => left.number - right.number);
    report.candidateCount = candidates.length;
    const selected = candidates.slice(0, limit);
    report.examined = selected.length;
    if (scope === 'ordinary' && selected.length > 0) {
        try {
            assertResumePlainLabels(gh);
        } catch (error) {
            if (!isThrottleError(error)) {
                throw error;
            }
            report.stopped = { number: null, phase: 'preflight', error: errorMessage(error), writes: [] };
            return emitOutcome(report, options, writeStdout);
        }
    }
    const state: ResumeRunState = { applied: [], changed: [], failed: [], stopped: null };
    for (const planned of selected) {
        applyOneCandidate(planned, scope, gh, log, state);
        if (state.stopped !== null) {
            break;
        }
    }
    if (state.stopped === null) {
        verifyApplied(state.applied, scope, gh, state);
    }
    report.applied = state.applied.map((entry) => entry.applied);
    report.changed = state.changed;
    report.failed = state.failed;
    report.stopped = state.stopped;
    if (!options.json) {
        log(`resume-apply ${scope}: open issues ${report.openIssues}; candidates ${report.candidateCount}`);
        log(
            `applied: ${report.applied.length}; changed: ${report.changed.length}; failed: ${report.failed.length}; stopped: ${
                report.stopped === null ? 'no' : `yes (#${String(report.stopped.number ?? 'metadata')})`
            }`
        );
    }
    return emitOutcome(report, options, writeStdout);
}
