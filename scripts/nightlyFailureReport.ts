import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readHostedArtifactZip } from './hostedWasmZip.ts';
import {
    formatNightlyFailureComment,
    MAX_UNIT_FAILURE_ARTIFACT_BYTES,
    NIGHTLY_UNIT_FAILURES_ARTIFACT,
    NIGHTLY_UNIT_FAILURES_FILE,
    parseNightlyUnitFailureSummary,
    type NightlyUnitFailureSummary,
    type UnitFailureBaseline,
} from './nightlyUnitFailures.ts';

export type NightlyWorkflowRun = {
    id: number;
    runAttempt: number;
    event: string;
    headBranch: string;
    headSha: string;
    status: string;
    conclusion: string | null;
};
export type NightlyRunArtifact = {
    id: number;
    name: string;
    expired: boolean;
    sizeInBytes: number;
    digest?: string;
    workflowRunId: number;
    workflowRunHeadSha: string;
    workflowRunHeadBranch: string;
};
export type NightlyReportPort = {
    listScheduledRuns(): Promise<NightlyWorkflowRun[]>;
    listRunArtifacts(runId: number): Promise<NightlyRunArtifact[]>;
    downloadArtifact(artifactId: number): Promise<Buffer>;
};

const NIGHTLY_ISSUE_TITLE = 'ci(nightly): health gates red on main';
const POSITIVE_INT = /^[1-9]\d*$/;
const SHA40 = /^[0-9a-f]{40}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_URL_PATTERN = /^https:\/\/[^\s]+\/actions\/runs\/[1-9]\d*$/;
const SHA256_DIGEST = /^sha256:([0-9a-f]{64})$/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return undefined;
    }
    return Object.fromEntries(Object.entries(value));
}

function isPosInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function cleanGhEnv(token: string): NodeJS.ProcessEnv {
    return {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        GH_TOKEN: token,
    };
}

function runGhText(token: string, args: readonly string[], label: string): string {
    try {
        return execFileSync('gh', args, {
            env: cleanGhEnv(token),
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            maxBuffer: MAX_UNIT_FAILURE_ARTIFACT_BYTES,
            timeout: 30_000,
        });
    } catch {
        throw new Error(`gh ${label} failed`);
    }
}

async function readBaselineArtifact(
    run: NightlyWorkflowRun,
    artifact: NightlyRunArtifact,
    port: NightlyReportPort
): Promise<{ summary: NightlyUnitFailureSummary } | { unavailableReason: string }> {
    if (artifact.expired) {
        return { unavailableReason: `unit failure artifact expired on run #${run.id}` };
    }
    if (
        !isPosInt(artifact.sizeInBytes) ||
        artifact.sizeInBytes > MAX_UNIT_FAILURE_ARTIFACT_BYTES ||
        artifact.workflowRunId !== run.id ||
        artifact.workflowRunHeadSha !== run.headSha ||
        artifact.workflowRunHeadBranch !== 'main'
    ) {
        return { unavailableReason: `unit failure artifact metadata mismatch on run #${run.id}` };
    }
    const zip = await port.downloadArtifact(artifact.id);
    if (zip.length !== artifact.sizeInBytes) {
        return { unavailableReason: `unit failure artifact size mismatch on run #${run.id}` };
    }
    const expectedHex = artifact.digest === undefined ? undefined : SHA256_DIGEST.exec(artifact.digest)?.[1];
    if (expectedHex === undefined) {
        return { unavailableReason: `unit failure artifact digest invalid on run #${run.id}` };
    }
    if (createHash('sha256').update(zip).digest('hex') !== expectedHex.toLowerCase()) {
        return { unavailableReason: `unit failure artifact digest mismatch on run #${run.id}` };
    }
    let files: Map<string, Buffer>;
    try {
        files = readHostedArtifactZip(zip, 1);
    } catch {
        return { unavailableReason: `unit failure artifact unreadable on run #${run.id}` };
    }
    const fileBuffer = files.get(NIGHTLY_UNIT_FAILURES_FILE);
    if (fileBuffer === undefined) {
        return { unavailableReason: `unit failure summary missing from artifact on run #${run.id}` };
    }
    const summary = parseNightlyUnitFailureSummary(fileBuffer.toString('utf8'));
    if (
        summary === undefined ||
        summary.runId !== run.id ||
        summary.attempt !== run.runAttempt ||
        summary.headSha !== run.headSha
    ) {
        return { unavailableReason: `unit failure summary invalid on run #${run.id}` };
    }
    if (!summary.complete) {
        return { unavailableReason: `unit suite was incomplete on run #${run.id}` };
    }
    return { summary };
}

export async function findPreviousUnitFailureBaseline(
    currentRunId: number,
    port: NightlyReportPort
): Promise<UnitFailureBaseline> {
    const candidates = (await port.listScheduledRuns())
        .filter(
            (run) =>
                run.id < currentRunId &&
                run.event === 'schedule' &&
                run.headBranch === 'main' &&
                run.status === 'completed' &&
                (run.conclusion === 'success' || run.conclusion === 'failure')
        )
        .sort((left, right) => right.id - left.id);
    if (candidates.length === 0) {
        return { kind: 'unavailable', reason: 'no previous completed scheduled Nightly run found' };
    }
    let firstReason: string | undefined;
    for (const run of candidates) {
        const artifacts = await port.listRunArtifacts(run.id);
        const matching = artifacts.filter((item) => item.name === NIGHTLY_UNIT_FAILURES_ARTIFACT);
        if (matching.length !== 1 || matching[0] === undefined) {
            firstReason ??=
                matching.length === 0
                    ? `no unit failure artifact on run #${run.id}`
                    : `ambiguous unit failure artifacts on run #${run.id}`;
            continue;
        }
        const outcome = await readBaselineArtifact(run, matching[0], port);
        if ('unavailableReason' in outcome) {
            firstReason ??= outcome.unavailableReason;
            continue;
        }
        return { kind: 'available', runId: run.id, headSha: run.headSha, summary: outcome.summary };
    }
    return { kind: 'unavailable', reason: firstReason ?? 'no complete unit failure baseline artifact found' };
}

function parseArrayItems(raw: string, key: string, label: string): Record<string, unknown>[] {
    const list = asRecord(JSON.parse(raw))?.[key];
    if (!Array.isArray(list)) {
        throw new TypeError(`Invalid GitHub ${label} response`);
    }
    return list.map(asRecord).filter((record): record is Record<string, unknown> => record !== undefined);
}

export function githubNightlyReportPort(token: string, repository: string): NightlyReportPort {
    const ghApi = (path: string, label: string): string =>
        runGhText(token, ['api', '--hostname', 'github.com', '--method', 'GET', path], label);
    return {
        listScheduledRuns(): Promise<NightlyWorkflowRun[]> {
            const path = `repos/${repository}/actions/workflows/nightly.yml/runs?event=schedule&branch=main&status=completed&per_page=20`;
            const runs: NightlyWorkflowRun[] = [];
            for (const rec of parseArrayItems(ghApi(path, 'list scheduled runs'), 'workflow_runs', 'workflow runs')) {
                const { id, run_attempt: runAttempt, event, head_branch, head_sha, status, conclusion } = rec;
                const validStrings =
                    typeof event === 'string' &&
                    typeof head_branch === 'string' &&
                    typeof head_sha === 'string' &&
                    typeof status === 'string';
                if (isPosInt(id) && isPosInt(runAttempt) && validStrings) {
                    const outcome = typeof conclusion === 'string' ? conclusion : null;
                    runs.push({
                        id,
                        runAttempt,
                        event,
                        headBranch: head_branch,
                        headSha: head_sha,
                        status,
                        conclusion: outcome,
                    });
                }
            }
            return Promise.resolve(runs);
        },
        listRunArtifacts(runId: number): Promise<NightlyRunArtifact[]> {
            const path = `repos/${repository}/actions/runs/${runId}/artifacts?name=${NIGHTLY_UNIT_FAILURES_ARTIFACT}&per_page=100`;
            const raw = ghApi(path, `list artifacts for run #${runId}`);
            const artifacts: NightlyRunArtifact[] = [];
            for (const rec of parseArrayItems(raw, 'artifacts', 'artifacts')) {
                const wf = asRecord(rec.workflow_run);
                const { id, name, expired, size_in_bytes: size, digest } = rec;
                const validSize = typeof size === 'number' && Number.isSafeInteger(size) && size >= 0;
                if (
                    wf !== undefined &&
                    isPosInt(id) &&
                    typeof name === 'string' &&
                    typeof expired === 'boolean' &&
                    validSize &&
                    isPosInt(wf.id) &&
                    typeof wf.head_sha === 'string' &&
                    typeof wf.head_branch === 'string'
                ) {
                    artifacts.push({
                        id,
                        name,
                        expired,
                        sizeInBytes: size,
                        digest: typeof digest === 'string' ? digest : undefined,
                        workflowRunId: wf.id,
                        workflowRunHeadSha: wf.head_sha,
                        workflowRunHeadBranch: wf.head_branch,
                    });
                }
            }
            return Promise.resolve(artifacts);
        },
        downloadArtifact(artifactId: number): Promise<Buffer> {
            const path = `repos/${repository}/actions/artifacts/${artifactId}/zip`;
            try {
                return Promise.resolve(
                    execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', path], {
                        env: cleanGhEnv(token),
                        stdio: ['ignore', 'pipe', 'pipe'],
                        maxBuffer: MAX_UNIT_FAILURE_ARTIFACT_BYTES + 1,
                        timeout: 60_000,
                    })
                );
            } catch {
                return Promise.reject(new Error(`gh download artifact #${artifactId} failed`));
            }
        },
    };
}

function readCurrentSummary(
    summaryPath: string | undefined,
    expectedRunId: number,
    expectedHeadSha: string
): NightlyUnitFailureSummary | undefined {
    if (!summaryPath || !existsSync(summaryPath)) {
        return undefined;
    }
    try {
        const stats = statSync(summaryPath);
        if (!stats.isFile() || stats.size > MAX_UNIT_FAILURE_ARTIFACT_BYTES) {
            return undefined;
        }
        const summary = parseNightlyUnitFailureSummary(readFileSync(summaryPath, 'utf8'));
        if (summary === undefined || summary.runId !== expectedRunId || summary.headSha !== expectedHeadSha) {
            return undefined;
        }
        return summary;
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Could not read current unit failure summary: ${detail}`);
        return undefined;
    }
}

function findExistingIssueNumber(token: string, repo: string): number | undefined {
    const search = `"${NIGHTLY_ISSUE_TITLE}" in:title`;
    const args = ['issue', 'list', '--repo', repo, '--state', 'open', '--search', search, '--json', 'number,title'];
    const parsed: unknown = JSON.parse(runGhText(token, args, 'issue list'));
    if (!Array.isArray(parsed)) {
        return undefined;
    }
    const items = parsed.map(asRecord).filter((record) => record !== undefined);
    const exact = items.find((item) => item.title === NIGHTLY_ISSUE_TITLE && isPosInt(item.number));
    const match = exact ?? items.find((item) => isPosInt(item.number));
    return match !== undefined && isPosInt(match.number) ? match.number : undefined;
}

function requireEnv(env: NodeJS.ProcessEnv, key: string, pattern?: RegExp): string {
    const value = env[key];
    if (value === undefined || value.length === 0 || (pattern !== undefined && !pattern.test(value))) {
        throw new Error(`${key} is missing or invalid`);
    }
    return value;
}

async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const token = requireEnv(env, 'GH_TOKEN');
    const repository = requireEnv(env, 'GITHUB_REPOSITORY', REPO_PATTERN);
    const runId = Number(requireEnv(env, 'RUN_ID', POSITIVE_INT));
    const headSha = requireEnv(env, 'HEAD_SHA', SHA40);
    const runUrl = requireEnv(env, 'RUN_URL', RUN_URL_PATTERN);
    const resultsRecord = asRecord(JSON.parse(requireEnv(env, 'RESULTS')));
    if (resultsRecord === undefined) {
        throw new TypeError('RESULTS must be a JSON object');
    }
    const failedJobs = Object.entries(resultsRecord)
        .filter(([, value]) => asRecord(value)?.result === 'failure')
        .map(([key]) => key);
    let baseline: UnitFailureBaseline;
    try {
        baseline = await findPreviousUnitFailureBaseline(runId, githubNightlyReportPort(token, repository));
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Unable to fetch previous Nightly baseline: ${detail}`);
        baseline = { kind: 'unavailable', reason: 'unable to fetch previous Nightly baseline' };
    }
    const currentSummary = readCurrentSummary(env.CURRENT_SUMMARY_PATH, runId, headSha);
    const body = formatNightlyFailureComment({ failedJobs, runUrl, currentHeadSha: headSha, currentSummary, baseline });
    const existingNumber = findExistingIssueNumber(token, repository);
    if (existingNumber !== undefined) {
        const args = ['issue', 'comment', String(existingNumber), '--repo', repository, '--body', body];
        runGhText(token, args, 'issue comment');
        return 0;
    }
    const createArgs = ['issue', 'create', '--repo', repository, '--title', NIGHTLY_ISSUE_TITLE, '--body', body];
    createArgs.push('--label', 'bug', '--label', 'priority:P1');
    const createdUrl = runGhText(token, createArgs, 'issue create').trim();
    const match = /\/([1-9]\d*)$/.exec(createdUrl);
    if (match?.[1] === undefined) {
        throw new Error(`gh issue create returned an unreadable url: ${createdUrl}`);
    }
    const patchPath = `repos/${repository}/issues/${match[1]}`;
    runGhText(token, ['api', '--hostname', 'github.com', '--method', 'PATCH', patchPath, '-f', 'status=Todo'], 'patch');
    return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.exitCode = await main();
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
