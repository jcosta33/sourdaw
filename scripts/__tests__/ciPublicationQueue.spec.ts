import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const directories: string[] = [];
afterEach(() => {
    for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function snapshot(runs: unknown, prs: unknown, jobs?: unknown, args: string[] = []) {
    const directory = mkdtempSync(join(tmpdir(), 'ci-queue-'));
    directories.push(directory);
    const log = join(directory, 'calls');
    const executable = join(directory, 'gh');
    writeFileSync(
        executable,
        `#!/usr/bin/env node\nconst fs = require('fs');\nfs.appendFileSync(process.env.LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconst path = process.argv.at(-1);\nconst responses = JSON.parse(process.env.RESPONSES);\nconst key = path.includes('/jobs?') ? 'jobs' : path.includes('/pulls?') ? 'prs' : 'runs';\nif (!(key in responses)) process.exit(1);\nprocess.stdout.write(JSON.stringify(responses[key]));\n`
    );
    chmodSync(executable, 0o755);
    const output = execFileSync(process.execPath, [resolve('scripts/ciPublicationQueue.ts'), ...args], {
        encoding: 'utf8',
        env: {
            ...process.env,
            PATH: process.env.PATH === undefined ? directory : `${directory}:${process.env.PATH}`,
            LOG: log,
            RESPONSES: JSON.stringify({ runs, prs, jobs }),
        },
    });
    return {
        result: JSON.parse(output),
        calls: readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
    };
}
const run = (id: number, sha: string, status = 'queued') => ({
    id,
    run_attempt: 2,
    head_repository: { id: 5 },
    head_branch: 'branch',
    head_sha: sha,
    status,
});
const pr = (sha: string) => ({ head: { repo: { id: 5 }, ref: 'branch', sha } });
const list = (rows: unknown[], total = rows.length) => ({ total_count: total, workflow_runs: rows });

describe('CI publication queue CLI', () => {
    it('separates workflow and sampled job states, with bounded GET calls', () => {
        const { result, calls } = snapshot(
            list([run(1, 'old'), run(2, 'new', 'pending')]),
            [pr('new')],
            { total_count: 2, jobs: [{ status: 'queued' }, { status: 'in_progress' }] },
            ['--jobs', '1']
        );
        expect(result.workflows.counts).toEqual({ queued: 1, pending: 1 });
        expect(result.workflows.unfinishedHeads).toEqual({ current: 1, superseded: 1, unknown: 0 });
        expect(result.workflows.unfinishedRuns.map((r: { head: string }) => r.head)).toEqual(['superseded', 'current']);
        expect(result.jobs).toMatchObject({ state: 'complete', counts: { queued: 1, in_progress: 1 }, attempt: 2 });
        expect(calls).toHaveLength(3);
        expect(
            calls.every((call: string[]) => call.slice(0, 5).join(' ') === 'api --hostname github.com --method GET')
        ).toBe(true);
        expect(calls[2].at(-1)).toContain('/actions/runs/1/attempts/2/jobs?per_page=100');
    });
    it('treats ambiguous, absent and incomplete associations as unknown, while any matching SHA is current', () => {
        const { result } = snapshot(list([run(1, 'old'), run(2, 'new')]), [pr('new'), pr('another')]);
        expect(result.workflows.unfinishedRuns.map((r: { head: string }) => r.head)).toEqual(['unknown', 'current']);
        expect(snapshot(list([run(1, 'old')]), []).result.workflows.unfinishedRuns[0].head).toBe('unknown');
        expect(snapshot(list([run(1, 'old')]), [pr('new'), {}]).result.workflows.unfinishedRuns[0].head).toBe(
            'unknown'
        );
    });
    it('labels partial pages, unknown states, and absent or unavailable job samples', () => {
        const result = snapshot(list([run(1, 'old', 'new_status')], 101), [pr('new')]).result;
        expect(result.workflows.state).toBe('partial');
        expect(result.workflows.counts).toEqual({ unknown: 1 });
        expect(
            snapshot(list([run(1, 'old', '__proto__'), run(2, 'old', 'constructor'), run(3, 'old', 'completed')]), [
                pr('new'),
            ]).result.workflows
        ).toMatchObject({
            counts: { unknown: 2, completed: 1 },
            unfinishedHeads: { current: 0, superseded: 2, unknown: 0 },
        });
        expect(result.jobs.state).toBe('not sampled');
        const missingPrs = snapshot(list([run(1, 'old')]), undefined).result;
        expect(missingPrs.openPullRequests.state).toBe('unavailable');
        expect(missingPrs.workflows.unfinishedHeads.unknown).toBe(1);
        const cappedPrs = snapshot(
            list([run(1, 'old')]),
            Array.from({ length: 100 }, () => pr('new'))
        ).result;
        expect(cappedPrs.openPullRequests.state).toBe('partial');
        expect(cappedPrs.workflows.unfinishedHeads.unknown).toBe(1);
        expect(snapshot(list([run(1, 'old')]), [pr('new')], {}, ['--jobs', '1']).result.jobs.state).toBe('unavailable');
        expect(snapshot(list([run(1, 'old')]), [pr('new')], undefined, ['--jobs', '1']).result.jobs.state).toBe(
            'unavailable'
        );
        expect(
            snapshot(list([run(1, 'old')]), [pr('new')], { total_count: 0, jobs: [] }, ['--jobs', '1']).result.jobs
        ).toMatchObject({ state: 'complete', observed: 0 });
        expect(
            snapshot(list([run(1, 'old')]), [pr('new')], { total_count: 101, jobs: [] }, ['--jobs', '1']).result.jobs
                .state
        ).toBe('partial');
    });
});
