import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-tree-'));
const primary = join(temp, 'primary');
const lane = join(temp, 'lane');
const store = join(temp, 'store');
function run(cmd: string, args: string[], cwd = root): string {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function git(cwd: string, ...args: string[]): string {
    return run('git', args, cwd);
}
function cli(role: string, action: string, actor: string, input: object = {}, target = store): any {
    return JSON.parse(
        run(
            'pnpm',
            [
                '--silent',
                `delivery:${role}`,
                action,
                '--store',
                target,
                '--actor',
                actor,
                '--input',
                JSON.stringify(input),
            ],
            primary
        )
    );
}
function concurrent(input: object): Promise<any> {
    return new Promise((resolve, reject) => {
        const child = spawn(
            'pnpm',
            [
                '--silent',
                'delivery:worker',
                'reserve',
                '--store',
                store,
                '--actor',
                'worker',
                '--input',
                JSON.stringify(input),
            ],
            { cwd: primary }
        );
        let out = '',
            err = '';
        child.stdout.on('data', (chunk) => {
            out += chunk;
        });
        child.stderr.on('data', (chunk) => {
            err += chunk;
        });
        child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
    });
}
afterAll(() => rmSync(temp, { recursive: true, force: true }));
describe('delivery entry points', () => {
    it('resumes and claims once, and fences the exact signed diff', async () => {
        mkdirSync(primary);
        writeFileSync(
            join(primary, 'package.json'),
            JSON.stringify({
                scripts: Object.fromEntries(
                    ['manager', 'lead', 'worker', 'coder'].map((role) => [
                        `delivery:${role}`,
                        `node ${join(root, 'scripts/deliveryTreeCli.ts')} ${role}`,
                    ])
                ),
            })
        );
        git(primary, 'init', '-b', 'main');
        git(primary, 'config', 'user.name', 'Fixture');
        git(primary, 'config', 'user.email', 'fixture@example.invalid');
        writeFileSync(join(primary, 'example'), 'base\n');
        git(primary, 'add', 'example', 'package.json');
        git(primary, 'commit', '-m', 'base');
        git(primary, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
        git(primary, 'worktree', 'add', '-b', 'feat/example', lane);
        git(primary, 'worktree', 'lock', '--reason', 'active:sourdaw-author', lane);
        expect(() => cli('worker', 'resume', 'worker', {}, join(lane, 'mistaken-store'))).toThrow(
            'store must be outside all registered worktrees'
        );
        writeFileSync(join(lane, 'example'), 'change\n');
        git(lane, 'add', 'example');
        git(lane, 'commit', '-m', 'change');
        expect(
            cli('worker', 'standalone', 'worker', {
                projectId: 'project',
                sliceId: 'slice',
                lane,
                branch: 'feat/example',
                coder: 'coder',
            }).created
        ).toBe(true);
        expect(cli('worker', 'standalone', 'worker', { projectId: 'project', sliceId: 'slice' }).resumed).toBe(true);
        const standalone = { projectId: 'project', sliceId: 'slice', lane, branch: 'feat/example', coder: 'coder' };
        expect(cli('worker', 'standalone', 'worker', standalone).resumed).toBe(true);
        expect(() => cli('worker', 'standalone', 'worker', { ...standalone, lane: join(temp, 'other') })).toThrow(
            'standalone lane conflicts with existing slice'
        );
        expect(() => cli('worker', 'standalone', 'worker', { ...standalone, branch: 'feat/other' })).toThrow(
            'standalone branch conflicts with existing slice'
        );
        expect(() => cli('worker', 'standalone', 'worker', { ...standalone, coder: 'other-coder' })).toThrow(
            'standalone coder conflicts with existing slice'
        );
        expect(cli('worker', 'resume', 'worker').slices).toMatchObject([
            { lane, branch: 'feat/example', coder: 'coder' },
        ]);

        expect(cli('worker', 'resume', 'worker').slices).toHaveLength(1);
        expect(cli('coder', 'resume', 'coder').slices).toEqual([{ id: 'slice', lane, branch: 'feat/example' }]);
        expect(() =>
            cli('worker', 'blind', 'worker', {
                sliceId: 'slice',
                requestId: 'early',
                headSha: git(lane, 'rev-parse', 'HEAD'),
                stance: 'correctness',
                bundle: temp,
            })
        ).toThrow('fresh exact-head worker signoff required');
        cli('worker', 'handoff', 'worker', {
            sliceId: 'slice',
            id: 'brief',
            to: 'coder',
            request: 'Implement',
            decisions: 'Use the local pattern',
            evidence: 'Read the repository',
            risks: 'Check edge cases',
            files: 'example',
            symbols: 'example',
            patterns: 'replace line',
            invariants: 'preserve data',
            validation: 'run test',
        });
        const tickets = await Promise.all([
            concurrent({ sliceId: 'slice', requestId: 'coding', handoffId: 'brief' }),
            concurrent({ sliceId: 'slice', requestId: 'coding', handoffId: 'brief' }),
        ]);
        expect(tickets.filter((t) => t.granted)).toHaveLength(1);
        expect(tickets[0].ticket.id).toBe(tickets[1].ticket.id);
        const diff = cli('worker', 'review-diff', 'worker', { sliceId: 'slice' });
        expect(diff.patch).toContain('+change');
        expect(() =>
            cli('worker', 'signoff', 'intruder', {
                sliceId: 'slice',
                baseSha: diff.baseSha,
                headSha: diff.headSha,
                digest: diff.digest,
                reviewedFullDiff: true,
                evidence: 'read patch',
            })
        ).toThrow();
        cli('worker', 'signoff', 'worker', {
            sliceId: 'slice',
            baseSha: diff.baseSha,
            headSha: diff.headSha,
            digest: diff.digest,
            reviewedFullDiff: true,
            evidence: 'read patch',
        });
        const originalBlind = {
            sliceId: 'slice',
            requestId: 'review',
            headSha: diff.headSha,
            stance: 'correctness',
            bundle: temp,
        };
        expect(cli('worker', 'blind', 'worker', originalBlind).granted).toBe(true);
        writeFileSync(join(lane, 'example'), 'new head\n');
        git(lane, 'add', 'example');
        git(lane, 'commit', '-m', 'new head');
        const currentHead = git(lane, 'rev-parse', 'HEAD');
        expect(() => cli('worker', 'blind', 'worker', { ...originalBlind, headSha: currentHead })).toThrow(
            'fresh exact-head worker signoff required'
        );
        const newDiff = cli('worker', 'review-diff', 'worker', { sliceId: 'slice' });
        expect(newDiff.headSha).toBe(currentHead);
        cli('worker', 'signoff', 'worker', {
            sliceId: 'slice',
            baseSha: newDiff.baseSha,
            headSha: newDiff.headSha,
            digest: newDiff.digest,
            reviewedFullDiff: true,
            evidence: 'read new full patch',
        });
        expect(() => cli('worker', 'blind', 'worker', originalBlind)).toThrow(
            'fresh exact-head worker signoff required'
        );
        const managed = join(temp, 'managed');
        expect(cli('manager', 'init', 'manager', { projectId: 'managed-project' }, managed).created).toBe(true);
        expect(cli('manager', 'init', 'manager', { projectId: 'managed-project' }, managed).resumed).toBe(true);
        expect(() => cli('manager', 'init', 'stranger', { projectId: 'managed-project' }, managed)).toThrow();
        cli(
            'manager',
            'register',
            'manager',
            {
                sliceId: 'managed-slice',
                worker: 'worker',
                lead: 'lead',
                coder: 'coder',
                lane,
                branch: 'feat/example',
                priority: 'high',
                budget: 'small',
                dependencies: [],
            },
            managed
        );
        expect(cli('manager', 'resume', 'manager', {}, managed).slices).toHaveLength(1);
        for (const [sliceId, worker, coder] of [
            ['slice-a', 'fixture-shared', 'coder-a'],
            ['slice-b', 'worker-b', 'fixture-shared'],
        ]) {
            cli(
                'manager',
                'register',
                'manager',
                {
                    sliceId,
                    worker,
                    coder,
                    lead: 'lead',
                    lane,
                    branch: 'feat/example',
                    priority: 'high',
                    budget: 'small',
                },
                managed
            );
        }
        cli(
            'worker',
            'handoff',
            'worker-b',
            {
                sliceId: 'slice-b',
                id: 'private-brief',
                to: 'fixture-shared',
                request: 'Implement',
                decisions: 'Use pattern',
                evidence: 'Read files',
                risks: 'Check state',
                files: 'example',
                symbols: 'example',
                patterns: 'replace line',
                invariants: 'preserve data',
                validation: 'run test',
            },
            managed
        );
        expect(cli('coder', 'resume', 'fixture-shared', {}, managed).handoffs.map((h: { id: string }) => h.id)).toEqual(
            ['private-brief']
        );
        expect(cli('worker', 'resume', 'fixture-shared', {}, managed).handoffs).toEqual([]);

        expect(() =>
            cli(
                'manager',
                'register',
                'manager',
                {
                    sliceId: 'constructor',
                    worker: 'worker',
                    lead: 'lead',
                    coder: 'coder',
                    lane,
                    branch: 'feat/example',
                    priority: 'high',
                    budget: 'small',
                },
                managed
            )
        ).toThrow();
        cli('manager', 'attach-pr', 'manager', { sliceId: 'managed-slice', pr: 42 }, managed);
        const next = cli('worker', 'review-diff', 'worker', { sliceId: 'managed-slice' }, managed);
        const nextHead: unknown = next.headSha;
        if (typeof nextHead !== 'string') {
            throw new TypeError('fixture review head is missing');
        }
        cli(
            'worker',
            'signoff',
            'worker',
            {
                sliceId: 'managed-slice',
                baseSha: next.baseSha,
                headSha: nextHead,
                digest: next.digest,
                reviewedFullDiff: true,
                evidence: 'read full diff',
            },
            managed
        );
        const bundle = join(primary, '.agents', 'review-bundles', `42-${nextHead}`);
        mkdirSync(bundle, { recursive: true });
        const blind = { sliceId: 'managed-slice', headSha: nextHead, stance: 'correctness', bundle };
        writeFileSync(
            join(bundle, 'manifest.json'),
            JSON.stringify({ pr: 42, baseRefName: 'main', baseSha: 'stale', headSha: nextHead })
        );
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow('bundle does not match lane');
        writeFileSync(
            join(bundle, 'manifest.json'),
            JSON.stringify({ pr: 42, baseRefName: 'main', baseSha: next.baseSha, headSha: nextHead })
        );
        expect(cli('worker', 'blind', 'worker', blind, managed).granted).toBe(true);
        expect(cli('worker', 'blind', 'worker', blind, managed).granted).toBe(false);
        const ordered = join(temp, 'ordered');
        cli('manager', 'init', 'manager', { projectId: 'ordered-project' }, ordered);
        for (const [sliceId, dependencies] of [
            ['a', []],
            ['b', ['a']],
            ['c', ['b']],
        ] as const) {
            cli(
                'manager',
                'register',
                'manager',
                {
                    sliceId,
                    dependencies,
                    worker: 'worker',
                    lead: 'lead',
                    coder: 'coder',
                    lane,
                    branch: 'feat/example',
                    priority: 'high',
                    budget: 'small',
                },
                ordered
            );
        }
        cli(
            'worker',
            'handoff',
            'worker',
            {
                sliceId: 'c',
                id: 'c-brief',
                to: 'coder',
                request: 'Implement',
                decisions: 'Use pattern',
                evidence: 'Read files',
                risks: 'Check state',
                files: 'example',
                symbols: 'example',
                patterns: 'replace line',
                invariants: 'preserve data',
                validation: 'run test',
            },
            ordered
        );
        const done = { decision: 'complete', evidence: 'validated' };
        expect(() => cli('worker', 'complete', 'worker', { sliceId: 'b', ...done }, ordered)).toThrow(
            'dependency incomplete'
        );
        expect(
            cli('worker', 'resume', 'worker', {}, ordered).slices.find((slice: { id: string }) => slice.id === 'b')
                .state
        ).toBe('active');
        expect(() => cli('worker', 'reserve', 'worker', { sliceId: 'c', handoffId: 'c-brief' }, ordered)).toThrow(
            'dependency incomplete'
        );
        const legacy = join(temp, 'legacy');
        mkdirSync(legacy);
        const latest = readdirSync(ordered)
            .filter((name) => /^\d{12}\.json$/u.test(name))
            .sort()
            .at(-1);
        if (!latest) {
            throw new Error('fixture revision missing');
        }
        const snapshot = JSON.parse(readFileSync(join(ordered, latest), 'utf8'));
        snapshot.revision += 1;
        snapshot.slices.b.state = 'complete';
        snapshot.slices.b.completion = done;
        writeFileSync(join(legacy, `${String(snapshot.revision).padStart(12, '0')}.json`), JSON.stringify(snapshot));
        expect(
            cli('worker', 'resume', 'worker', {}, legacy).slices.find((slice: { id: string }) => slice.id === 'b').state
        ).toBe('complete');
        expect(() => cli('worker', 'complete', 'worker', { sliceId: 'c', ...done }, legacy)).toThrow(
            'dependency incomplete'
        );
        expect(
            cli('worker', 'resume', 'worker', {}, legacy).slices.find((slice: { id: string }) => slice.id === 'c').state
        ).toBe('active');
        expect(() => cli('worker', 'reserve', 'worker', { sliceId: 'c', handoffId: 'c-brief' }, legacy)).toThrow(
            'dependency incomplete'
        );
        cli('worker', 'complete', 'worker', { sliceId: 'a', ...done }, ordered);
        cli('worker', 'complete', 'worker', { sliceId: 'b', ...done }, ordered);
        expect(cli('worker', 'reserve', 'worker', { sliceId: 'c', handoffId: 'c-brief' }, ordered).granted).toBe(true);
        cli('worker', 'complete', 'worker', { sliceId: 'a', ...done }, legacy);
        expect(cli('worker', 'reserve', 'worker', { sliceId: 'c', handoffId: 'c-brief' }, legacy).granted).toBe(true);
    }, 60000);
});
