import { spawnSync } from 'node:child_process';

import { withGhChildLocation } from './tokenBearingChildPlacement.ts';

type RecordValue = Record<string, unknown>;
type Attribution = 'current' | 'superseded' | 'unknown';
const host = 'github.com';
const repo = 'repos/jcosta33/sourdaw';
const pageSize = 100;
const knownStatuses = new Set(['queued', 'in_progress', 'completed', 'pending', 'waiting', 'requested']);

function record(value: unknown): RecordValue | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : undefined;
}

function get(path: string): unknown {
    const args = ['api', '--hostname', host, '--method', 'GET', path];
    const result = withGhChildLocation('gh', args, process.cwd(), process.env, (location) =>
        spawnSync('gh', args, { ...location, encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
    );
    if (result.error || result.status !== 0) {
        throw new Error(`GET ${path} unavailable`);
    }
    try {
        return JSON.parse(result.stdout);
    } catch {
        throw new Error(`GET ${path} returned malformed JSON`);
    }
}

function page(value: unknown, key?: string): { rows: unknown[]; partial: boolean } {
    if (!key) {
        if (!Array.isArray(value)) {
            throw new TypeError('malformed page');
        }
        return { rows: value, partial: value.length >= pageSize };
    }
    const data = record(value);
    if (
        !data ||
        !Array.isArray(data[key]) ||
        !Number.isSafeInteger(data.total_count) ||
        Number(data.total_count) < data[key].length
    ) {
        throw new Error('malformed page');
    }
    return { rows: data[key], partial: Number(data.total_count) > data[key].length || data[key].length >= pageSize };
}

function statuses(rows: unknown[]): { counts: Record<string, number>; incomplete: boolean } {
    const counts: Record<string, number> = {};
    let incomplete = false;
    for (const row of rows) {
        const status = record(row)?.status;
        if (typeof status !== 'string' || !knownStatuses.has(status)) {
            incomplete = true;
            counts.unknown = (counts.unknown ?? 0) + 1;
        } else {
            counts[status] = (counts[status] ?? 0) + 1;
        }
    }
    return { counts, incomplete };
}

function head(row: unknown): { id: number; branch: string; sha: string } | undefined {
    const obj = record(row);
    const nested = record(obj?.head);
    const repoId = record(nested?.repo)?.id;
    if (
        !Number.isSafeInteger(repoId) ||
        typeof nested?.ref !== 'string' ||
        !nested.ref ||
        typeof nested.sha !== 'string' ||
        !nested.sha
    ) {
        return undefined;
    }
    return { id: Number(repoId), branch: nested.ref, sha: nested.sha };
}

function attribution(row: RecordValue, prs: unknown[], partial: boolean): Attribution {
    const id = record(row.head_repository)?.id;
    if (
        !Number.isSafeInteger(id) ||
        typeof row.head_branch !== 'string' ||
        !row.head_branch ||
        typeof row.head_sha !== 'string' ||
        !row.head_sha
    ) {
        return 'unknown';
    }
    const heads = prs.map(head);
    const matches = heads.filter((h) => h !== undefined && h.id === id && h.branch === row.head_branch);
    if (matches.some((h) => h?.sha === row.head_sha)) {
        return 'current';
    }
    if (partial || heads.some((h) => !h) || matches.length !== 1) {
        return 'unknown';
    }
    return 'superseded';
}

function sampleJobs(args: string[], rows: unknown[]): unknown {
    let jobs: unknown = { state: 'not sampled' };
    if (args.length > 0) {
        const selected = rows.map(record).find((run) => String(run?.id) === args[1]);
        if (!selected || !Number.isSafeInteger(selected.run_attempt) || Number(selected.run_attempt) < 1) {
            jobs = { state: 'unavailable', reason: 'run or attempt missing from workflow sample' };
        } else {
            try {
                const jobPage = page(
                    get(
                        `${repo}/actions/runs/${String(args[1])}/attempts/${Number(selected.run_attempt)}/jobs?per_page=100`
                    ),
                    'jobs'
                );
                const counts = statuses(jobPage.rows);
                jobs = {
                    state: jobPage.partial || counts.incomplete ? 'partial' : 'complete',
                    run: args[1],
                    attempt: selected.run_attempt,
                    observed: jobPage.rows.length,
                    counts: counts.counts,
                };
            } catch (error) {
                jobs = { state: 'unavailable', reason: error instanceof Error ? error.message : 'unavailable' };
            }
        }
    }
    return jobs;
}

function main(args: string[]): void {
    if (args.length === 1 && args[0] === '--help') {
        console.log('Usage: node scripts/ciPublicationQueue.ts [--jobs <run-id>]');
        return;
    }
    if (args.length > 0 && !(args.length === 2 && args[0] === '--jobs' && /^[1-9]\d*$/.test(String(args[1])))) {
        throw new Error('Usage: node scripts/ciPublicationQueue.ts [--jobs <run-id>]');
    }
    const workflows = page(
        get(`${repo}/actions/workflows/health-gates.yml/runs?event=pull_request&per_page=100`),
        'workflow_runs'
    );
    let prs: { rows: unknown[]; partial: boolean } | undefined;
    let prError: string | undefined;
    try {
        prs = page(get(`${repo}/pulls?state=open&per_page=100`));
    } catch (error) {
        prError = error instanceof Error ? error.message : 'unavailable';
    }
    const workflowStatuses = statuses(workflows.rows);
    const runs = workflows.rows.map((value) => {
        const run = record(value);
        const label: Attribution = run && prs ? attribution(run, prs.rows, prs.partial) : 'unknown';
        return {
            id: run?.id ?? null,
            attempt: run?.run_attempt ?? null,
            status: run?.status ?? null,
            head: label,
        };
    });
    const unfinished = runs.filter((run) => run.status !== 'completed');
    const headCounts: Record<Attribution, number> = { current: 0, superseded: 0, unknown: 0 };
    for (const run of unfinished) {
        headCounts[run.head]++;
    }
    const jobs = sampleJobs(args, workflows.rows);
    let openPullRequests: { state: string; reason?: string; observed?: number } = {
        state: 'unavailable',
        reason: prError,
    };
    if (prs) {
        openPullRequests = {
            state: prs.partial || prs.rows.some((pr) => !head(pr)) ? 'partial' : 'complete page',
            observed: prs.rows.length,
        };
    }
    console.log(
        JSON.stringify(
            {
                scope: 'One recent page of pull_request Health gates workflow runs; jobs are a separate optional sample, not runner capacity.',
                workflows: {
                    state: workflows.partial || workflowStatuses.incomplete ? 'partial' : 'complete page',
                    observed: workflows.rows.length,
                    counts: workflowStatuses.counts,
                    unfinishedHeads: headCounts,
                    unfinishedRuns: unfinished,
                },
                openPullRequests,
                jobs,
            },
            null,
            2
        )
    );
}

try {
    main(process.argv.slice(2));
} catch (error) {
    console.error(error instanceof Error ? error.message : 'unavailable');
    process.exitCode = 1;
}
