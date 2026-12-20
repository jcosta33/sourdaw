import { execFileSync, spawn } from 'node:child_process';
import {
    existsSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { pathWithinWorktree, storeOnRepositoryVolume } from '../deliveryTree.ts';

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-tree-'));
const primary = join(temp, 'primary');
const lane = join(temp, 'lane');
const store = join(temp, 'store');
const syntheticToken = ['gh', 'p', '_', 'review', 'repair', 'fixture'].join('');
const requiredBundleArtifacts = [
    'diff.patch',
    'manifest.json',
    'pr.md',
    'review-size.json',
    'risk-plan.json',
    'contracts/AGENTS.md',
    'contracts/CLAUDE.md',
];
function run(cmd: string, args: string[], cwd = root, env?: NodeJS.ProcessEnv): string {
    return execFileSync(cmd, args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(env === undefined ? {} : { env }),
    }).trim();
}
function git(cwd: string, ...args: string[]): string {
    return run('git', args, cwd);
}
function cli(
    role: string,
    action: string,
    actor: string,
    input: object = {},
    target = store,
    env?: NodeJS.ProcessEnv
): any {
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
            primary,
            env === undefined ? undefined : { ...process.env, ...env }
        )
    );
}
function writeBundle(
    directory: string,
    pr: number,
    range: { baseSha: string; headSha: string; patch: string },
    options: { generated?: string[]; patch?: string; manifest?: object } = {}
): void {
    mkdirSync(join(directory, 'contracts'), { recursive: true });
    writeFileSync(join(directory, 'diff.patch'), options.patch ?? range.patch);
    writeFileSync(join(directory, 'pr.md'), '# Review bundle\n');
    writeFileSync(join(directory, 'review-size.json'), '{}\n');
    writeFileSync(join(directory, 'risk-plan.json'), '{}\n');
    writeFileSync(join(directory, 'contracts', 'AGENTS.md'), '# Contract\n');
    writeFileSync(join(directory, 'contracts', 'CLAUDE.md'), '# Contract\n');
    writeFileSync(
        join(directory, 'manifest.json'),
        JSON.stringify({
            pr,
            baseRefName: 'main',
            baseSha: range.baseSha,
            headSha: range.headSha,
            generated: options.generated ?? requiredBundleArtifacts,
            ...options.manifest,
        })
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
describe('store location predicates', () => {
    it('treats case-variant typed paths as the same registered worktree', () => {
        const identities = new Map<string, string>([
            ['/base', '1:1'],
            ['/base/lane', '1:20'],
            ['/base/LANE', '1:20'],
            ['/base/other', '1:30'],
        ]);
        const identityOf = (path: string) => identities.get(path);
        expect(pathWithinWorktree('/base/LANE/store', '/base/lane', identityOf)).toBe(true);
        expect(pathWithinWorktree('/base/other/store', '/base/lane', identityOf)).toBe(false);
    });
    it('requires the nearest existing ancestor to share the repository device', () => {
        const devices = new Map<string, number>([
            ['/repo', 1],
            ['/mount', 2],
        ]);
        const deviceOf = (path: string) => devices.get(path);
        expect(storeOnRepositoryVolume('/repo/new/store', '/repo', deviceOf)).toBe(true);
        expect(storeOnRepositoryVolume('/mount/new/store', '/repo', deviceOf)).toBe(false);
    });
});
describe('delivery entry points', () => {
    it('publishes the repository delivery entry point for every role', () => {
        const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
            scripts?: Record<string, string>;
        };
        for (const role of ['manager', 'lead', 'worker', 'coder']) {
            expect(manifest.scripts?.[`delivery:${role}`]).toBe(`node scripts/deliveryTreeCli.ts ${role}`);
        }
    });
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
        expect(() => cli('worker', 'resume', 'worker', {}, join(primary, 'mistaken-store'))).toThrow(
            'store must be outside all registered worktrees'
        );
        mkdirSync(join(lane, 'nested'));
        symlinkSync(join(lane, 'nested'), join(temp, 'lane-link'));
        expect(() =>
            cli('manager', 'init', 'manager', { projectId: 'escaped' }, `${temp}/lane-link/../escaped-store`)
        ).toThrow('store must be outside all registered worktrees');
        expect(existsSync(join(lane, 'escaped-store'))).toBe(false);
        const refusedInit = join(temp, 'refused-init');
        expect(() => cli('manager', 'init', 'manager', {}, refusedInit)).toThrow('missing projectId');
        expect(existsSync(refusedInit)).toBe(false);
        const refusedUnsafeInit = join(temp, 'refused-unsafe-init');
        expect(() => cli('manager', 'init', 'manager', { projectId: syntheticToken }, refusedUnsafeInit)).toThrow(
            /contains a GitHub token/u
        );
        expect(existsSync(refusedUnsafeInit)).toBe(false);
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
        const duplicateStandalone = join(temp, 'duplicate-standalone');
        expect(() =>
            cli(
                'worker',
                'standalone',
                'worker',
                {
                    projectId: 'project',
                    sliceId: 'duplicate',
                    lane,
                    branch: 'feat/example',
                    coder: 'worker',
                },
                duplicateStandalone
            )
        ).toThrow('duplicate role identity');
        expect(existsSync(duplicateStandalone)).toBe(false);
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
        const fsmonitorMarker = join(temp, 'fsmonitor-ran');
        const fsmonitor = join(temp, 'fsmonitor.sh');
        writeFileSync(fsmonitor, `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > '${fsmonitorMarker}'\n`, { mode: 0o755 });
        git(lane, 'config', 'core.fsmonitor', fsmonitor);
        let diff: any;
        try {
            diff = cli('worker', 'review-diff', 'worker', { sliceId: 'slice' }, store, {
                GH_TOKEN: syntheticToken,
            });
        } finally {
            git(lane, 'config', '--unset', 'core.fsmonitor');
        }
        expect(existsSync(fsmonitorMarker)).toBe(false);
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
        const tamperedDigest = `${diff.digest.slice(0, -1)}${diff.digest.endsWith('0') ? '1' : '0'}`;
        const signoffAttempt = (changes: object) =>
            cli('worker', 'signoff', 'worker', {
                sliceId: 'slice',
                baseSha: diff.baseSha,
                headSha: diff.headSha,
                digest: diff.digest,
                reviewedFullDiff: true,
                evidence: 'read patch',
                ...changes,
            });
        expect(() => signoffAttempt({ digest: tamperedDigest })).toThrow('exact full diff attestation required');
        expect(() => signoffAttempt({ baseSha: '0'.repeat(40) })).toThrow('exact full diff attestation required');
        expect(() => signoffAttempt({ reviewedFullDiff: false })).toThrow('exact full diff attestation required');
        expect(() => signoffAttempt({ reviewedFullDiff: undefined })).toThrow('exact full diff attestation required');
        expect(cli('worker', 'resume', 'worker').slices[0].signoff).toBeUndefined();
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
        const standaloneBlind = cli('worker', 'blind', 'worker', originalBlind);
        expect(standaloneBlind.granted).toBe(true);
        expect(standaloneBlind.ticket.bundle).toBe(realpathSync(temp));
        const workerDispatches = cli('worker', 'resume', 'worker').dispatches;
        expect(workerDispatches.map((dispatch: { kind: string }) => dispatch.kind).sort()).toEqual([
            'blind',
            'reserve',
        ]);
        expect(workerDispatches).toContainEqual(
            expect.objectContaining({ id: tickets[0].ticket.id, kind: 'reserve', status: 'pending' })
        );
        expect(cli('coder', 'resume', 'coder').dispatches).toEqual([
            { id: tickets[0].ticket.id, sliceId: 'slice', handoffId: 'brief', status: 'pending' },
        ]);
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
        expect(cli('manager', 'resume', 'manager', {}, managed).handoffs).toEqual([]);
        expect(cli('lead', 'resume', 'lead', {}, managed).handoffs).toEqual([]);
        expect(() =>
            cli(
                'lead',
                'handoff',
                'lead',
                {
                    sliceId: 'slice-a',
                    id: 'non-adjacent',
                    to: 'coder-a',
                    request: 'Implement',
                    decisions: 'Use pattern',
                    evidence: 'Read files',
                    risks: 'Check state',
                },
                managed
            )
        ).toThrow('handoff must be between adjacent owners');
        const managerView = cli('manager', 'resume', 'manager', {}, managed);
        expect(managerView.slices).toHaveLength(3);
        expect(managerView.slices[0]).toEqual({
            id: 'managed-slice',
            state: 'active',
            priority: 'high',
            budget: 'small',
            lead: 'lead',
            dependencies: [],
        });
        for (const duplicate of [
            { sliceId: 'duplicate-worker', worker: 'duplicate', lead: 'duplicate', coder: 'coder' },
            { sliceId: 'duplicate-manager', worker: 'worker-x', lead: 'manager', coder: 'coder-x' },
        ]) {
            expect(() =>
                cli(
                    'manager',
                    'register',
                    'manager',
                    { ...duplicate, lane, branch: 'feat/example', priority: 'high', budget: 'small' },
                    managed
                )
            ).toThrow('duplicate role identity');
        }
        cli(
            'manager',
            'register',
            'manager',
            {
                sliceId: 'slice-other-lead',
                worker: 'worker-other',
                lead: 'other-lead',
                coder: 'coder-other',
                lane,
                branch: 'feat/example',
                priority: 'low',
                budget: 'small',
            },
            managed
        );
        const leadView = cli('lead', 'resume', 'lead', {}, managed);
        expect(leadView.slices.map((slice: { id: string }) => slice.id)).toEqual([
            'managed-slice',
            'slice-a',
            'slice-b',
        ]);
        expect(leadView.slices).toContainEqual({
            id: 'slice-a',
            state: 'active',
            priority: 'high',
            budget: 'small',
            worker: 'fixture-shared',
        });
        expect(cli('manager', 'resume', 'manager', {}, managed).slices).toContainEqual({
            id: 'slice-other-lead',
            state: 'active',
            priority: 'low',
            budget: 'small',
            lead: 'other-lead',
            dependencies: [],
        });
        expect(
            cli('worker', 'resume', 'worker-b', {}, managed).slices.map((slice: { id: string }) => slice.id)
        ).toEqual(['slice-b']);
        expect(cli('worker', 'resume', 'worker', {}, managed).slices.map((slice: { id: string }) => slice.id)).toEqual([
            'managed-slice',
        ]);
        expect(
            cli('worker', 'resume', 'fixture-shared', {}, managed).slices.map((slice: { id: string }) => slice.id)
        ).toEqual(['slice-a']);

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
            JSON.stringify({
                pr: 42,
                baseRefName: 'main',
                baseSha: 'stale',
                headSha: nextHead,
                generated: requiredBundleArtifacts,
            })
        );
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow('bundle does not match lane');
        writeFileSync(
            join(bundle, 'manifest.json'),
            JSON.stringify({
                pr: 42,
                baseRefName: 'main',
                baseSha: next.baseSha,
                headSha: nextHead,
                generated: requiredBundleArtifacts,
            })
        );
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow(
            'review bundle is missing generated artifact'
        );
        writeBundle(bundle, 42, next);
        writeFileSync(join(bundle, 'diff.patch'), `${next.patch} `);
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow(
            'bundle diff.patch differs from the signed diff'
        );
        writeBundle(bundle, 42, next, { generated: requiredBundleArtifacts.slice(0, -1) });
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow(
            'review bundle is missing required artifacts'
        );
        writeBundle(bundle, 42, next);
        rmSync(join(bundle, 'review-size.json'));
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow(
            'review bundle is missing generated artifact'
        );
        writeBundle(bundle, 42, next);
        const bundleAlias = join(temp, 'managed-bundle-alias');
        symlinkSync(bundle, bundleAlias);
        const granted = cli('worker', 'blind', 'worker', { ...blind, bundle: bundleAlias }, managed);
        expect(granted.granted).toBe(true);
        expect(granted.ticket.bundle).toBe(realpathSync(bundle));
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
        const dependencyDiff = cli('worker', 'review-diff', 'worker', { sliceId: 'c' }, ordered);
        cli(
            'worker',
            'signoff',
            'worker',
            {
                sliceId: 'c',
                baseSha: dependencyDiff.baseSha,
                headSha: dependencyDiff.headSha,
                digest: dependencyDiff.digest,
                reviewedFullDiff: true,
                evidence: 'read full diff',
            },
            ordered
        );
        expect(() =>
            cli(
                'worker',
                'blind',
                'worker',
                {
                    sliceId: 'c',
                    headSha: dependencyDiff.headSha,
                    stance: 'correctness',
                    bundle: temp,
                },
                ordered
            )
        ).toThrow('dependency incomplete');
        expect(cli('worker', 'resume', 'worker', {}, ordered).dispatches).toEqual([]);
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
        const invalidBase = structuredClone(snapshot);
        const seedStore = (name: string, mutate: (tree: any) => void, revisionOffset = 0): string => {
            const directory = join(temp, name);
            mkdirSync(directory, { recursive: true });
            const tree = structuredClone(invalidBase);
            mutate(tree);
            writeFileSync(
                join(directory, `${String(tree.revision + revisionOffset).padStart(12, '0')}.json`),
                JSON.stringify(tree)
            );
            return directory;
        };
        const assertInvalidStore = (directory: string, message: string | RegExp): void => {
            const files = readdirSync(directory).sort();
            expect(() => cli('worker', 'resume', 'worker', {}, directory)).toThrow(message);
            expect(() =>
                cli(
                    'worker',
                    'complete',
                    'worker',
                    { sliceId: 'a', decision: 'complete', evidence: 'validated' },
                    directory
                )
            ).toThrow(message);
            expect(readdirSync(directory).sort()).toEqual(files);
        };
        assertInvalidStore(
            seedStore('invalid-revision', () => {}, 1),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-slice', (tree) => {
                delete tree.slices.a.worker;
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-handoff', (tree) => {
                tree.handoffs[0].version = 2;
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-version', (tree) => {
                tree.version = 2;
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-duplicates', (tree) => {
                tree.slices.a.coder = tree.slices.a.worker;
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-credential', (tree) => {
                tree.slices.a.priority = syntheticToken;
            }),
            /contains a GitHub token/u
        );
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
        const attachStore = join(temp, 'attach-store');
        cli('manager', 'init', 'manager', { projectId: 'attach-project' }, attachStore);
        cli(
            'manager',
            'register',
            'manager',
            {
                sliceId: 'attach-slice',
                worker: 'worker',
                lead: 'lead',
                coder: 'coder',
                lane,
                branch: 'feat/example',
                priority: 'high',
                budget: 'small',
            },
            attachStore
        );
        const attachDiff = cli('worker', 'review-diff', 'worker', { sliceId: 'attach-slice' }, attachStore);
        cli(
            'worker',
            'signoff',
            'worker',
            {
                sliceId: 'attach-slice',
                baseSha: attachDiff.baseSha,
                headSha: attachDiff.headSha,
                digest: attachDiff.digest,
                reviewedFullDiff: true,
                evidence: 'read full diff',
            },
            attachStore
        );
        expect(
            cli(
                'worker',
                'blind',
                'worker',
                { sliceId: 'attach-slice', headSha: attachDiff.headSha, stance: 'correctness', bundle: temp },
                attachStore
            ).granted
        ).toBe(true);
        expect(() => cli('manager', 'attach-pr', 'manager', { sliceId: 'attach-slice', pr: 43 }, attachStore)).toThrow(
            'bundle is not the canonical protected review bundle'
        );
        expect(
            'pr' in
                cli('worker', 'resume', 'worker', {}, attachStore).slices.find(
                    (slice: { id: string }) => slice.id === 'attach-slice'
                )
        ).toBe(false);
        const boundStore = join(temp, 'bound-store');
        cli('manager', 'init', 'manager', { projectId: 'bound-project' }, boundStore);
        cli(
            'manager',
            'register',
            'manager',
            {
                sliceId: 'bound-slice',
                worker: 'worker',
                lead: 'lead',
                coder: 'coder',
                lane,
                branch: 'feat/example',
                priority: 'high',
                budget: 'small',
            },
            boundStore
        );
        const boundDiff = cli('worker', 'review-diff', 'worker', { sliceId: 'bound-slice' }, boundStore);
        cli(
            'worker',
            'signoff',
            'worker',
            {
                sliceId: 'bound-slice',
                baseSha: boundDiff.baseSha,
                headSha: boundDiff.headSha,
                digest: boundDiff.digest,
                reviewedFullDiff: true,
                evidence: 'read full diff',
            },
            boundStore
        );
        const boundBundle = join(primary, '.agents', 'review-bundles', `44-${boundDiff.headSha}`);
        writeBundle(boundBundle, 44, boundDiff);
        expect(
            cli(
                'worker',
                'blind',
                'worker',
                {
                    sliceId: 'bound-slice',
                    headSha: boundDiff.headSha,
                    stance: 'correctness',
                    bundle: boundBundle,
                },
                boundStore
            ).granted
        ).toBe(true);
        cli('manager', 'attach-pr', 'manager', { sliceId: 'bound-slice', pr: 44 }, boundStore);
        expect(
            cli('worker', 'resume', 'worker', {}, boundStore).slices.find(
                (slice: { id: string }) => slice.id === 'bound-slice'
            ).pr
        ).toBe(44);
    }, 60000);
});
