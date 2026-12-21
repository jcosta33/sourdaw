import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    cpSync,
    existsSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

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
        env,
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
    env?: NodeJS.ProcessEnv,
    cwd = primary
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
            cwd,
            env === undefined ? undefined : { ...process.env, ...env }
        )
    );
}
function writeBundle(
    directory: string,
    pr: number,
    range: { baseSha: string; headSha: string },
    patch: Buffer,
    options: { generated?: string[]; manifest?: object } = {}
): void {
    mkdirSync(join(directory, 'contracts'), { recursive: true });
    writeFileSync(join(directory, 'diff.patch'), patch);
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
function rawDiff(lanePath: string, range: { baseSha: string; headSha: string }): Buffer {
    return execFileSync('git', ['-C', lanePath, 'diff', `${range.baseSha}...${range.headSha}`], {
        maxBuffer: 128 * 1024 * 1024,
    });
}
function expectRawDiff(
    lanePath: string,
    range: { baseSha: string; headSha: string; digest: string; patch: string; patchBase64: string }
): Buffer {
    const raw = rawDiff(lanePath, range);
    expect(raw.toString('utf8')).toBe(range.patch);
    expect(range.patchBase64).toBeTypeOf('string');
    const decoded = Buffer.from(range.patchBase64, 'base64');
    expect(decoded.equals(raw)).toBe(true);
    expect(createHash('sha256').update(decoded).digest('hex')).toBe(range.digest);
    expect(createHash('sha256').update(raw).digest('hex')).toBe(range.digest);
    return raw;
}
function createFixtureRepository(name: string): { repository: string; worktree: string } {
    const repository = join(temp, `${name}-primary`);
    const worktree = join(temp, `${name}-lane`);
    mkdirSync(repository);
    writeFileSync(
        join(repository, 'package.json'),
        JSON.stringify({
            scripts: Object.fromEntries(
                ['manager', 'lead', 'worker', 'coder'].map((role) => [
                    `delivery:${role}`,
                    `node ${join(root, 'scripts/deliveryTreeCli.ts')} ${role}`,
                ])
            ),
        })
    );
    git(repository, 'init', '-b', 'main');
    git(repository, 'config', 'user.name', 'Fixture');
    git(repository, 'config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(repository, 'example'), 'base\n');
    git(repository, 'add', 'example', 'package.json');
    git(repository, 'commit', '-m', 'base');
    git(repository, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(repository, 'worktree', 'add', '-b', `feat/${name}`, worktree);
    git(repository, 'worktree', 'lock', '--reason', 'active:sourdaw-author', worktree);
    return { repository, worktree };
}
function latestStorePath(storeDirectory: string): string {
    const latest = readdirSync(storeDirectory)
        .filter((name) => /^\d{12}\.json$/u.test(name))
        .sort()
        .at(-1);
    if (!latest) {
        throw new Error('fixture revision missing');
    }
    return join(storeDirectory, latest);
}
function readLatestStore(storeDirectory: string): any {
    return JSON.parse(readFileSync(latestStorePath(storeDirectory), 'utf8'));
}
function editLatestStore(storeDirectory: string, edit: (tree: any) => void): void {
    const tree = readLatestStore(storeDirectory);
    edit(tree);
    writeFileSync(latestStorePath(storeDirectory), JSON.stringify(tree));
}
function beginIndexRefresh(path: string, year: number): void {
    const past = new Date(year, 0, 1);
    utimesSync(path, past, past);
}
afterAll(() => rmSync(temp, { recursive: true, force: true }));
writeFileSync(join(temp, 'case-probe'), '');
const caseInsensitive = existsSync(join(temp, 'CASE-PROBE'));
function filesystemIdentity(path: string): string | undefined {
    try {
        const info = statSync(path);
        return `${String(info.dev)}:${String(info.ino)}`;
    } catch (error) {
        if (
            error instanceof Error &&
            'code' in error &&
            (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ENAMETOOLONG')
        ) {
            return undefined;
        }
        throw error;
    }
}
function findOffDeviceMount(): string | undefined {
    const probe = spawnSync('df', ['-Pk'], { encoding: 'utf8' });
    if (probe.status !== 0) {
        return undefined;
    }
    const device = statSync(temp).dev;
    for (const line of probe.stdout.trim().split('\n').slice(1)) {
        const columns = line.trim().split(/\s+/u);
        if (columns.length < 6) {
            continue;
        }
        const mount = columns.slice(5).join(' ');
        try {
            if (statSync(mount).dev !== device) {
                return mount;
            }
        } catch {
            continue;
        }
    }
    return undefined;
}
const offDeviceMount = findOffDeviceMount();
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
    it('probes filesystem aliases when the registered worktree identity is unavailable', () => {
        const base = join(temp, 'predicate-missing-identity');
        mkdirSync(base);
        const worktree = join(base, 'lane');
        expect(pathWithinWorktree(worktree, worktree, filesystemIdentity)).toBe(true);
        expect(pathWithinWorktree(join(worktree, 'store'), worktree, filesystemIdentity)).toBe(true);
        expect(pathWithinWorktree(join(base, 'lane-other', 'store'), worktree, filesystemIdentity)).toBe(false);
        expect(pathWithinWorktree(join(base, 'other', 'store'), worktree, filesystemIdentity)).toBe(false);
        expect(readdirSync(base)).toEqual([]);
    });
    it.skipIf(!caseInsensitive)('detects sharp-s alias spellings of a missing registered worktree', () => {
        const base = join(temp, 'predicate-sharp-s');
        mkdirSync(base);
        expect(pathWithinWorktree(join(base, 'STRASSE', 'store'), join(base, 'straße'), filesystemIdentity)).toBe(true);
        expect(readdirSync(base)).toEqual([]);
    });
    it.skipIf(!caseInsensitive)('detects Unicode-normalized alias spellings of a missing registered worktree', () => {
        const base = join(temp, 'predicate-unicode');
        mkdirSync(base);
        expect(pathWithinWorktree(join(base, 'Cafe\u0301', 'store'), join(base, 'Caf\u00E9'), filesystemIdentity)).toBe(
            true
        );
        expect(readdirSync(base)).toEqual([]);
    });
    it('allows a distinct spelling on case-sensitive alias semantics', () => {
        const identities = new Map<string, string>([['/base', '1:1']]);
        const identityOf = (path: string) => identities.get(path);
        const caseSensitiveProbe = (
            _anchor: string,
            worktreeParts: readonly string[],
            storeParts: readonly string[]
        ): boolean =>
            storeParts.length >= worktreeParts.length &&
            worktreeParts.every((part, index) => part === storeParts[index]);
        expect(pathWithinWorktree('/base/lane/store', '/base/Lane', identityOf, caseSensitiveProbe)).toBe(false);
        expect(pathWithinWorktree('/base/Lane/store', '/base/Lane', identityOf, caseSensitiveProbe)).toBe(true);
        let probeCalled = false;
        expect(
            pathWithinWorktree('/other/store', '/base/Lane', identityOf, () => {
                probeCalled = true;
                return true;
            })
        ).toBe(false);
        expect(probeCalled).toBe(false);
    });
    it('honors alias spellings through the injected probe', () => {
        const identities = new Map<string, string>([['/base', '1:1']]);
        const identityOf = (path: string) => identities.get(path);
        const caseInsensitiveProbe = (
            _anchor: string,
            worktreeParts: readonly string[],
            storeParts: readonly string[]
        ): boolean =>
            storeParts.length >= worktreeParts.length &&
            worktreeParts.every((part, index) => {
                const storePart = storeParts[index];
                return (
                    storePart !== undefined &&
                    part.normalize('NFC').toUpperCase() === storePart.normalize('NFC').toUpperCase()
                );
            });
        expect(pathWithinWorktree('/base/STRASSE/store', '/base/straße', identityOf, caseInsensitiveProbe)).toBe(true);
        expect(pathWithinWorktree('/base/Cafe\u0301/store', '/base/Caf\u00E9', identityOf, caseInsensitiveProbe)).toBe(
            true
        );
        expect(pathWithinWorktree('/base/STRASSE-other/store', '/base/straße', identityOf, caseInsensitiveProbe)).toBe(
            false
        );
    });
    it('refuses and removes the probe directory when probing fails', () => {
        const base = join(temp, 'predicate-probe-failure');
        mkdirSync(base);
        const longComponent = 'x'.repeat(300);
        expect(
            pathWithinWorktree(join(base, longComponent, 'store'), join(base, longComponent), filesystemIdentity)
        ).toBe(true);
        expect(readdirSync(base)).toEqual([]);
        expect(
            pathWithinWorktree(
                '/base/lane/store',
                '/base/Lane',
                (path) => (path === '/base' ? '1:1' : undefined),
                () => {
                    throw new Error('probe denied');
                }
            )
        ).toBe(true);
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
        const manifest: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
        for (const role of ['manager', 'lead', 'worker', 'coder']) {
            expect(manifest).toHaveProperty(`scripts.delivery:${role}`, `node scripts/deliveryTreeCli.ts ${role}`);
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
        const credentialRan = join(temp, 'credential-probe-ran');
        const credentialLeaked = join(temp, 'credential-probe-leaked');
        const credentialProbe = join(temp, 'credential-probe.sh');
        writeFileSync(
            credentialProbe,
            `#!/bin/sh\nprintf ran > '${credentialRan}'\nif [ -n "$GH_TOKEN" ]; then printf leaked > '${credentialLeaked}'; fi\n`,
            { mode: 0o755 }
        );
        git(lane, 'config', 'hook.delivery-probe.event', 'post-index-change');
        git(lane, 'config', 'hook.delivery-probe.command', credentialProbe);
        beginIndexRefresh(join(lane, 'example'), 2000);
        run('git', ['status', '--porcelain'], lane, { ...process.env, GH_TOKEN: syntheticToken });
        expect(existsSync(credentialRan)).toBe(true);
        expect(existsSync(credentialLeaked)).toBe(true);
        rmSync(credentialRan, { force: true });
        rmSync(credentialLeaked, { force: true });
        git(lane, 'config', 'core.fsmonitor', fsmonitor);
        beginIndexRefresh(join(lane, 'example'), 2001);
        let diff: any;
        try {
            diff = cli('worker', 'review-diff', 'worker', { sliceId: 'slice' }, store, {
                GH_TOKEN: syntheticToken,
            });
            expect(existsSync(credentialRan)).toBe(true);
            expect(existsSync(credentialLeaked)).toBe(false);
        } finally {
            git(lane, 'config', '--unset', 'core.fsmonitor');
            git(lane, 'config', '--unset', 'hook.delivery-probe.event');
            git(lane, 'config', '--unset', 'hook.delivery-probe.command');
            rmSync(credentialProbe, { force: true });
        }
        expect(existsSync(fsmonitorMarker)).toBe(false);
        expectRawDiff(lane, diff);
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
        ).toThrow('only assigned worker can sign off');
        const tamperedDigest = `${String(diff.digest.slice(0, -1))}${diff.digest.endsWith('0') ? '1' : '0'}`;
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
        expect(() => signoffAttempt({ headSha: 'f'.repeat(40) })).toThrow('exact full diff attestation required');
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
        expectRawDiff(lane, newDiff);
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
        expect(() => cli('manager', 'init', 'stranger', { projectId: 'managed-project' }, managed)).toThrow(
            'store already owned'
        );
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
        expect(cli('worker', 'resume', 'worker-b', {}, managed).handoffs.map((h: { id: string }) => h.id)).toEqual([
            'private-brief',
        ]);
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
            { sliceId: 'duplicate-coder-worker', worker: 'duplicate-cw', lead: 'lead-cw', coder: 'duplicate-cw' },
            { sliceId: 'duplicate-coder-lead', worker: 'worker-cl', lead: 'duplicate-cl', coder: 'duplicate-cl' },
            { sliceId: 'duplicate-coder-manager', worker: 'worker-cm', lead: 'lead-cm', coder: 'manager' },
            { sliceId: 'duplicate-worker-manager', worker: 'manager', lead: 'lead-wm', coder: 'coder-wm' },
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
        ).toThrow('invalid stable ID');
        cli('manager', 'attach-pr', 'manager', { sliceId: 'managed-slice', pr: 42 }, managed);
        const next = cli('worker', 'review-diff', 'worker', { sliceId: 'managed-slice' }, managed);
        const nextPatch = expectRawDiff(lane, next);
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
        writeBundle(bundle, 42, next, nextPatch);
        writeFileSync(join(bundle, 'diff.patch'), `${nextPatch.toString('utf8')} `);
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow(
            'bundle diff.patch differs from the signed diff'
        );
        writeBundle(bundle, 42, next, nextPatch, { generated: requiredBundleArtifacts.slice(0, -1) });
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow(
            'review bundle is missing required artifacts'
        );
        writeBundle(bundle, 42, next, nextPatch);
        rmSync(join(bundle, 'review-size.json'));
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow(
            'review bundle is missing generated artifact'
        );
        writeBundle(bundle, 42, next, nextPatch);
        for (const manifest of [{ headSha: 'f'.repeat(40) }, { pr: 41 }, { baseRefName: 'release' }]) {
            writeBundle(bundle, 42, next, nextPatch, { manifest });
            expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow('bundle does not match lane');
        }
        writeBundle(bundle, 42, next, nextPatch);
        const outsideArtifact = join(temp, 'managed-outside-artifact');
        writeFileSync(outsideArtifact, 'outside\n');
        symlinkSync(outsideArtifact, join(bundle, 'escaped-artifact.txt'));
        writeBundle(bundle, 42, next, nextPatch, {
            generated: [...requiredBundleArtifacts, 'escaped-artifact.txt'],
        });
        expect(() => cli('worker', 'blind', 'worker', blind, managed)).toThrow('invalid manifest');
        rmSync(join(bundle, 'escaped-artifact.txt'));
        writeFileSync(join(bundle, 'ordinary-artifact.txt'), 'ordinary\n');
        writeBundle(bundle, 42, next, nextPatch, {
            generated: [...requiredBundleArtifacts, 'ordinary-artifact.txt'],
        });
        const bundleAlias = join(temp, 'managed-bundle-alias');
        symlinkSync(bundle, bundleAlias);
        const granted = cli('worker', 'blind', 'worker', { ...blind, bundle: bundleAlias }, managed);
        expect(granted.granted).toBe(true);
        expect(granted.ticket.bundle).toBe(realpathSync(bundle));
        expect(cli('worker', 'blind', 'worker', blind, managed).granted).toBe(false);
        cli(
            'worker',
            'handoff',
            'worker',
            {
                sliceId: 'managed-slice',
                id: 'managed-brief',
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
            managed
        );
        const managedReserve = cli(
            'worker',
            'reserve',
            'worker',
            { sliceId: 'managed-slice', handoffId: 'managed-brief' },
            managed
        ).ticket;
        expect(cli('worker', 'resume', 'worker', {}, managed).dispatches).toEqual([granted.ticket, managedReserve]);
        expect(cli('worker', 'resume', 'worker', {}, managed).handoffs.map((h: { id: string }) => h.id)).toEqual([
            'managed-brief',
        ]);
        expect(cli('coder', 'resume', 'coder', {}, managed).dispatches).toEqual([
            {
                id: managedReserve.id,
                sliceId: 'managed-slice',
                handoffId: 'managed-brief',
                status: 'pending',
            },
        ]);
        expect(cli('coder', 'resume', 'coder', {}, managed).handoffs.map((h: { id: string }) => h.id)).toEqual([
            'managed-brief',
        ]);
        expect(cli('manager', 'resume', 'manager', {}, managed).dispatches).toEqual([]);
        expect(cli('lead', 'resume', 'lead', {}, managed).dispatches).toEqual([]);
        expect(cli('manager', 'resume', 'manager', {}, managed).handoffs).toEqual([]);
        expect(cli('lead', 'resume', 'lead', {}, managed).handoffs).toEqual([]);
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
        expectRawDiff(lane, dependencyDiff);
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
        cli(
            'worker',
            'handoff',
            'worker',
            {
                sliceId: 'a',
                id: 'a-brief',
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
        const orderedTicket = cli(
            'worker',
            'reserve',
            'worker',
            { sliceId: 'a', handoffId: 'a-brief' },
            ordered
        ).ticket;
        expect(cli('worker', 'resume', 'worker', {}, ordered).dispatches).toEqual([orderedTicket]);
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
            seedStore('invalid-dispatch-kind', (tree) => {
                tree.dispatches[orderedTicket.id].kind = 'stale';
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-dispatch-status', (tree) => {
                tree.dispatches[orderedTicket.id].status = 'done';
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-dispatch-retired', (tree) => {
                tree.dispatches[orderedTicket.id].retired = false;
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-dispatch-session', (tree) => {
                tree.dispatches[orderedTicket.id].session = { headSha: 'missing-session-id' };
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-dispatch-owner', (tree) => {
                tree.dispatches[orderedTicket.id].owner = '';
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-dispatch-key', (tree) => {
                tree.dispatches[orderedTicket.id].id = 'different-dispatch';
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
            seedStore('invalid-manager-worker', (tree) => {
                tree.slices.a.worker = tree.manager;
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-lead-worker', (tree) => {
                tree.slices.a.lead = tree.slices.a.worker;
            }),
            'invalid tree version or revision'
        );
        assertInvalidStore(
            seedStore('invalid-lead-coder', (tree) => {
                tree.slices.a.lead = tree.slices.a.coder;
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
        expectRawDiff(lane, attachDiff);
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
        const boundPatch = expectRawDiff(lane, boundDiff);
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
        const boundBundle = join(primary, '.agents', 'review-bundles', `44-${String(boundDiff.headSha)}`);
        writeBundle(boundBundle, 44, boundDiff, boundPatch);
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
    it('refuses a store inside a deleted registered worktree', () => {
        const fixture = createFixtureRepository('deleted-worktree');
        const deletedWorktree = join(temp, 'deleted-lane');
        git(fixture.repository, 'worktree', 'add', '-b', 'feat/deleted', deletedWorktree);
        git(fixture.repository, 'worktree', 'lock', '--reason', 'active:sourdaw-author', deletedWorktree);
        rmSync(deletedWorktree, { recursive: true, force: true });
        const registeredDeleted = join(realpathSync(temp), 'deleted-lane');
        expect(git(fixture.repository, 'worktree', 'list', '--porcelain')).toContain(`worktree ${registeredDeleted}`);
        const deletedStore = join(deletedWorktree, 'store');
        expect(() =>
            cli(
                'manager',
                'init',
                'manager',
                { projectId: 'deleted-project' },
                deletedStore,
                undefined,
                fixture.repository
            )
        ).toThrow('store must be outside all registered worktrees');
        expect(existsSync(join(registeredDeleted, 'store'))).toBe(false);
        expect(existsSync(deletedStore)).toBe(false);
    });
    it.skipIf(!caseInsensitive)('refuses a differently-cased store spelling in a deleted registered worktree', () => {
        const fixture = createFixtureRepository('deleted-case-lane');
        const deletedWorktree = join(temp, 'deleted-case-target');
        git(fixture.repository, 'worktree', 'add', '-b', 'feat/deleted-case', deletedWorktree);
        git(fixture.repository, 'worktree', 'lock', '--reason', 'active:sourdaw-author', deletedWorktree);
        rmSync(deletedWorktree, { recursive: true, force: true });
        const registeredDeleted = join(realpathSync(temp), 'deleted-case-target');
        expect(git(fixture.repository, 'worktree', 'list', '--porcelain')).toContain(`worktree ${registeredDeleted}`);
        const variantDeleted = join(temp, 'DELETED-CASE-TARGET');
        expect(variantDeleted).not.toBe(deletedWorktree);
        expect(existsSync(variantDeleted)).toBe(false);
        const variantStore = join(variantDeleted, 'store');
        expect(() =>
            cli(
                'manager',
                'init',
                'manager',
                { projectId: 'deleted-case-project' },
                variantStore,
                undefined,
                fixture.repository
            )
        ).toThrow('store must be outside all registered worktrees');
        expect(existsSync(variantStore)).toBe(false);
        expect(existsSync(join(deletedWorktree, 'store'))).toBe(false);
        expect(existsSync(join(registeredDeleted, 'store'))).toBe(false);
    });
    it.skipIf(!caseInsensitive)('refuses a sharp-s alias spelling in a deleted registered worktree', () => {
        const fixture = createFixtureRepository('deleted-sharp-s-lane');
        const deletedWorktree = join(temp, 'straße');
        git(fixture.repository, 'worktree', 'add', '-b', 'feat/deleted-sharp-s', deletedWorktree);
        git(fixture.repository, 'worktree', 'lock', '--reason', 'active:sourdaw-author', deletedWorktree);
        rmSync(deletedWorktree, { recursive: true, force: true });
        const registeredDeleted = join(realpathSync(temp), 'straße');
        expect(git(fixture.repository, 'worktree', 'list', '--porcelain')).toContain(`worktree ${registeredDeleted}`);
        const aliasDeleted = join(temp, 'STRASSE');
        expect(aliasDeleted).not.toBe(deletedWorktree);
        expect(existsSync(aliasDeleted)).toBe(false);
        const aliasStore = join(aliasDeleted, 'store');
        const before = readdirSync(temp);
        expect(() =>
            cli(
                'manager',
                'init',
                'manager',
                { projectId: 'deleted-sharp-s-project' },
                aliasStore,
                undefined,
                fixture.repository
            )
        ).toThrow('store must be outside all registered worktrees');
        expect(existsSync(aliasStore)).toBe(false);
        expect(existsSync(join(deletedWorktree, 'store'))).toBe(false);
        expect(readdirSync(temp)).toEqual(before);
    });
    it.skipIf(!caseInsensitive)(
        'refuses a Unicode-normalization alias spelling in a deleted registered worktree',
        () => {
            const fixture = createFixtureRepository('deleted-unicode-lane');
            const deletedWorktree = join(temp, 'Caf\u00E9');
            git(fixture.repository, 'worktree', 'add', '-b', 'feat/deleted-unicode', deletedWorktree);
            git(fixture.repository, 'worktree', 'lock', '--reason', 'active:sourdaw-author', deletedWorktree);
            rmSync(deletedWorktree, { recursive: true, force: true });
            const registeredDeleted = join(realpathSync(temp), 'Caf\u00E9');
            expect(git(fixture.repository, 'worktree', 'list', '--porcelain')).toContain(
                `worktree ${registeredDeleted}`
            );
            const aliasDeleted = join(temp, 'Cafe\u0301');
            expect(aliasDeleted).not.toBe(deletedWorktree);
            expect(existsSync(aliasDeleted)).toBe(false);
            const aliasStore = join(aliasDeleted, 'store');
            const before = readdirSync(temp);
            expect(() =>
                cli(
                    'manager',
                    'init',
                    'manager',
                    { projectId: 'deleted-unicode-project' },
                    aliasStore,
                    undefined,
                    fixture.repository
                )
            ).toThrow('store must be outside all registered worktrees');
            expect(existsSync(aliasStore)).toBe(false);
            expect(existsSync(join(deletedWorktree, 'store'))).toBe(false);
            expect(readdirSync(temp)).toEqual(before);
        }
    );
    it.skipIf(!caseInsensitive)('refuses a case-variant spelling of a registered worktree through the CLI', () => {
        const fixture = createFixtureRepository('case-lane');
        const variantLane = join(dirname(fixture.worktree), basename(fixture.worktree).toUpperCase());
        expect(variantLane).not.toBe(fixture.worktree);
        expect(existsSync(variantLane)).toBe(true);
        const caseStore = join(variantLane, 'case-store');
        expect(() =>
            cli('manager', 'init', 'manager', { projectId: 'case-project' }, caseStore, undefined, fixture.repository)
        ).toThrow('store must be outside all registered worktrees');
        expect(existsSync(join(fixture.worktree, 'case-store'))).toBe(false);
    });
    it.skipIf(offDeviceMount === undefined)('refuses an off-device store through the CLI', () => {
        const mount = offDeviceMount;
        if (mount === undefined) {
            throw new Error('fixture off-device mount is missing');
        }
        const fixture = createFixtureRepository('volume-lane');
        expect(statSync(mount).dev).not.toBe(statSync(temp).dev);
        const offDeviceStore = join(mount, 'sourdaw-delivery-tree-off-device-store');
        expect(() =>
            cli(
                'manager',
                'init',
                'manager',
                { projectId: 'volume-project' },
                offDeviceStore,
                undefined,
                fixture.repository
            )
        ).toThrow('store must be on the repository volume');
        expect(existsSync(offDeviceStore)).toBe(false);
    });
    it('revalidates every blind ticket when attaching a PR', () => {
        const fixture = createFixtureRepository('revalidation');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const branch = 'feat/revalidation';
        const revalidationStore = join(temp, 'revalidation-store');
        cli(
            'manager',
            'init',
            'manager',
            { projectId: 'revalidation-project' },
            revalidationStore,
            undefined,
            repository
        );
        for (const sliceId of [
            'alias-pending',
            'unbound',
            'unbound-reject',
            'rerequest',
            'stale-pending',
            'stale-signoff',
        ]) {
            cli(
                'manager',
                'register',
                'manager',
                {
                    sliceId,
                    worker: 'worker',
                    lead: 'lead',
                    coder: 'coder',
                    lane: lanePath,
                    branch,
                    priority: 'high',
                    budget: 'small',
                },
                revalidationStore,
                undefined,
                repository
            );
        }
        const first = cli(
            'worker',
            'review-diff',
            'worker',
            { sliceId: 'alias-pending' },
            revalidationStore,
            undefined,
            repository
        );
        const firstPatch = expectRawDiff(lanePath, first);
        const signoff = (sliceId: string, range: any, evidence: string): void => {
            cli(
                'worker',
                'signoff',
                'worker',
                {
                    sliceId,
                    baseSha: range.baseSha,
                    headSha: range.headSha,
                    digest: range.digest,
                    reviewedFullDiff: true,
                    evidence,
                },
                revalidationStore,
                undefined,
                repository
            );
        };
        const blind = (sliceId: string, headSha: string, bundle: string): any =>
            cli(
                'worker',
                'blind',
                'worker',
                { sliceId, headSha, stance: 'correctness', bundle },
                revalidationStore,
                undefined,
                repository
            );
        const attach = (sliceId: string, pr: number): any =>
            cli('manager', 'attach-pr', 'manager', { sliceId, pr }, revalidationStore, undefined, repository);
        const workerView = (): any => cli('worker', 'resume', 'worker', {}, revalidationStore, undefined, repository);

        const canonicalBundle = join(repository, '.agents', 'review-bundles', `201-${String(first.headSha)}`);
        writeBundle(canonicalBundle, 201, first, firstPatch);
        signoff('alias-pending', first, 'read full diff');
        const aliasTicket = blind('alias-pending', first.headSha, canonicalBundle).ticket;
        const aliasBundle = join(temp, 'revalidation-bundle-alias');
        symlinkSync(canonicalBundle, aliasBundle);
        editLatestStore(revalidationStore, (tree) => {
            tree.dispatches[aliasTicket.id].bundle = aliasBundle;
        });
        attach('alias-pending', 201);
        expect(workerView().slices.find((slice: any) => slice.id === 'alias-pending').pr).toBe(201);
        expect(workerView().dispatches.find((dispatch: any) => dispatch.id === aliasTicket.id).bundle).toBe(
            realpathSync(canonicalBundle)
        );

        signoff('unbound', first, 'read full diff');
        const unboundTicket = blind('unbound', first.headSha, temp).ticket;
        const unboundBundle = join(repository, '.agents', 'review-bundles', `203-${String(first.headSha)}`);
        writeBundle(unboundBundle, 203, first, firstPatch);
        attach('unbound', 203);
        expect(workerView().slices.find((slice: any) => slice.id === 'unbound').pr).toBe(203);
        expect(workerView().dispatches.find((dispatch: any) => dispatch.id === unboundTicket.id).bundle).toBe(
            realpathSync(unboundBundle)
        );

        signoff('unbound-reject', first, 'read full diff');
        const rejectTicket = blind('unbound-reject', first.headSha, temp).ticket;
        editLatestStore(revalidationStore, (tree) => {
            const dispatch = tree.dispatches[rejectTicket.id];
            delete dispatch.baseSha;
            delete dispatch.headSha;
            delete dispatch.bundle;
        });
        for (const status of ['session', 'handoff-only', 'pending']) {
            editLatestStore(revalidationStore, (tree) => {
                const dispatch = tree.dispatches[rejectTicket.id];
                dispatch.status = status;
                if (status === 'session') {
                    dispatch.session = { id: 'unbound-reject-session', headSha: first.headSha };
                    dispatch.model = 'fixture-model';
                }
            });
            expect(() => attach('unbound-reject', 207)).toThrow('blind ticket does not match the current signoff');
        }

        signoff('rerequest', first, 'read full diff');
        const rerequest = blind('rerequest', first.headSha, temp);
        expect(rerequest.granted).toBe(true);
        const rerequestBundle = join(repository, '.agents', 'review-bundles', `206-${String(first.headSha)}`);
        writeBundle(rerequestBundle, 206, first, firstPatch);
        const repeated = blind('rerequest', first.headSha, rerequestBundle);
        expect(repeated.granted).toBe(false);
        expect(repeated.ticket.id).toBe(rerequest.ticket.id);
        expect(repeated.ticket.bundle).toBe(realpathSync(rerequestBundle));
        expect(workerView().dispatches.find((dispatch: any) => dispatch.id === rerequest.ticket.id).bundle).toBe(
            realpathSync(rerequestBundle)
        );
        attach('rerequest', 206);

        signoff('stale-pending', first, 'read full diff');
        const stalePendingTicket = blind('stale-pending', first.headSha, temp).ticket;
        signoff('stale-signoff', first, 'read full diff');
        const staleSignoffTicket = blind('stale-signoff', first.headSha, temp).ticket;
        editLatestStore(revalidationStore, (tree) => {
            const dispatch = tree.dispatches[staleSignoffTicket.id];
            dispatch.status = 'session';
            dispatch.session = { id: 'stale-signoff-session', headSha: first.headSha };
            dispatch.model = 'fixture-model';
        });

        writeFileSync(join(lanePath, 'example'), 'second head\n');
        git(lanePath, 'add', 'example');
        git(lanePath, 'commit', '-m', 'second head');
        const second = cli(
            'worker',
            'review-diff',
            'worker',
            { sliceId: 'stale-pending' },
            revalidationStore,
            undefined,
            repository
        );
        expectRawDiff(lanePath, second);
        expect(() => attach('stale-signoff', 205)).toThrow('fresh exact-head worker signoff required');
        signoff('stale-pending', second, 'read second full diff');
        signoff('stale-signoff', second, 'read second full diff');
        const retiredView = workerView();
        const retiredState = readLatestStore(revalidationStore);
        expect(retiredState.dispatches[stalePendingTicket.id]).toMatchObject({ retired: true, status: 'pending' });
        expect(retiredState.dispatches[staleSignoffTicket.id]).toMatchObject({
            retired: true,
            status: 'session',
            session: { id: 'stale-signoff-session', headSha: first.headSha },
        });
        expect(retiredView.dispatches.find((dispatch: any) => dispatch.id === stalePendingTicket.id)).toBeUndefined();
        expect(retiredView.dispatches.find((dispatch: any) => dispatch.id === staleSignoffTicket.id)).toBeUndefined();
        attach('stale-pending', 204);
        attach('stale-signoff', 205);
        const finalView = workerView();
        for (const [sliceId, pr] of [
            ['alias-pending', 201],
            ['unbound', 203],
            ['rerequest', 206],
            ['stale-pending', 204],
            ['stale-signoff', 205],
        ] as const) {
            expect(finalView.slices.find((slice: any) => slice.id === sliceId).pr).toBe(pr);
        }
        expect(finalView.slices.find((slice: any) => slice.id === 'unbound-reject').pr).toBeUndefined();
    }, 60000);
    it('records dispatch outcomes and refuses invalid transitions', () => {
        const fixture = createFixtureRepository('dispatch-state');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const dispatchStore = join(temp, 'dispatch-state-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, dispatchStore, undefined, repository);
        call('manager', 'init', 'manager', { projectId: 'dispatch-state-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'dispatch-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/dispatch-state',
            priority: 'high',
            budget: 'small',
        });
        const range = call('worker', 'review-diff', 'worker', { sliceId: 'dispatch-slice' });
        const patch = expectRawDiff(lanePath, range);
        call('worker', 'signoff', 'worker', {
            sliceId: 'dispatch-slice',
            baseSha: range.baseSha,
            headSha: range.headSha,
            digest: range.digest,
            reviewedFullDiff: true,
            evidence: 'read full diff',
        });
        const pr = 501;
        const dispatchBundle = join(repository, '.agents', 'review-bundles', `${pr}-${String(range.headSha)}`);
        writeBundle(dispatchBundle, pr, range, patch);
        call('manager', 'attach-pr', 'manager', { sliceId: 'dispatch-slice', pr });
        const blind = (stance: string): any =>
            call('worker', 'blind', 'worker', {
                sliceId: 'dispatch-slice',
                headSha: range.headSha,
                stance,
                bundle: dispatchBundle,
            });
        const ticketFor = (ticketId: string): any =>
            call('worker', 'resume', 'worker', {}).dispatches.find((dispatch: any) => dispatch.id === ticketId);
        const record = (ticketId: string, extra: object): any =>
            call('worker', 'record-dispatch', 'worker', {
                sliceId: 'dispatch-slice',
                id: ticketId,
                ...extra,
            });
        const first = blind('correctness').ticket;
        record(first.id, { outcome: 'session', sessionId: 'session-one', model: 'fixture-model' });
        expect(ticketFor(first.id)).toEqual({
            ...first,
            status: 'session',
            session: { id: 'session-one', headSha: range.headSha },
            model: 'fixture-model',
        });
        const second = blind('security').ticket;
        record(second.id, { outcome: 'handoff-only' });
        expect(ticketFor(second.id)).toEqual({ ...second, status: 'handoff-only' });
        expect(() =>
            record(second.id, { outcome: 'session', sessionId: 'session-two', model: 'fixture-model' })
        ).toThrow('ticket not pending for owner');
        const third = blind('third').ticket;
        expect(() => record(third.id, { outcome: 'session' })).toThrow('missing sessionId');
        expect(() => record(third.id, { outcome: 'session', sessionId: 'session-three' })).toThrow('missing model');
        expect(() => record(third.id, { outcome: 'unexpected' })).toThrow('unknown dispatch outcome');
        expect(ticketFor(third.id).status).toBe('pending');
        expect(() =>
            record(third.id, { outcome: 'session', sessionId: 'session-one', model: 'fixture-model' })
        ).toThrow('session reused');
        expect(() => record(third.id, { outcome: 'session', sessionId: 'worker', model: 'fixture-model' })).toThrow(
            'session reused'
        );
        expect(ticketFor(third.id).status).toBe('pending');
        editLatestStore(dispatchStore, (tree) => {
            tree.dispatches[third.id].owner = 'different-worker';
        });
        expect(() => record(third.id, { outcome: 'handoff-only' })).toThrow('ticket not pending for owner');
    }, 60000);
    it('revalidates every blind ticket on a slice before attaching a PR', () => {
        const fixture = createFixtureRepository('multiple-blind');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const multipleStore = join(temp, 'multiple-blind-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, multipleStore, undefined, repository);
        call('manager', 'init', 'manager', { projectId: 'multiple-blind-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'multiple-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/multiple-blind',
            priority: 'high',
            budget: 'small',
        });
        const range = call('worker', 'review-diff', 'worker', { sliceId: 'multiple-slice' });
        const patch = expectRawDiff(lanePath, range);
        call('worker', 'signoff', 'worker', {
            sliceId: 'multiple-slice',
            baseSha: range.baseSha,
            headSha: range.headSha,
            digest: range.digest,
            reviewedFullDiff: true,
            evidence: 'read full diff',
        });
        const pr = 301;
        const bundleDir = join(repository, '.agents', 'review-bundles', `${pr}-${String(range.headSha)}`);
        writeBundle(bundleDir, pr, range, patch);
        const first = call('worker', 'blind', 'worker', {
            sliceId: 'multiple-slice',
            headSha: range.headSha,
            stance: 'correctness',
            bundle: bundleDir,
        }).ticket;
        const second = call('worker', 'blind', 'worker', {
            sliceId: 'multiple-slice',
            headSha: range.headSha,
            stance: 'security',
            bundle: bundleDir,
        }).ticket;
        expect(first.id).not.toBe(second.id);
        expect(call('worker', 'resume', 'worker', {}).dispatches).toHaveLength(2);
        editLatestStore(multipleStore, (tree) => {
            delete tree.dispatches[second.id].bundle;
        });
        expect(() => call('manager', 'attach-pr', 'manager', { sliceId: 'multiple-slice', pr })).toThrow(
            'blind ticket does not match the current signoff'
        );
        expect(
            call('worker', 'resume', 'worker', {}).slices.find((slice: any) => slice.id === 'multiple-slice').pr
        ).toBeUndefined();
        editLatestStore(multipleStore, (tree) => {
            tree.dispatches[second.id].bundle = realpathSync(bundleDir);
        });
        call('manager', 'attach-pr', 'manager', { sliceId: 'multiple-slice', pr });
        call('worker', 'record-dispatch', 'worker', {
            sliceId: 'multiple-slice',
            id: first.id,
            outcome: 'session',
            sessionId: 'multiple-session',
            model: 'fixture-model',
        });
        call('worker', 'record-dispatch', 'worker', {
            sliceId: 'multiple-slice',
            id: second.id,
            outcome: 'handoff-only',
        });
        const view = call('worker', 'resume', 'worker', {});
        expect(view.slices.find((slice: any) => slice.id === 'multiple-slice').pr).toBe(pr);
        expect(view.dispatches).toHaveLength(2);
        expect(view.dispatches).toContainEqual(expect.objectContaining({ id: first.id, status: 'session' }));
        expect(view.dispatches).toContainEqual(expect.objectContaining({ id: second.id, status: 'handoff-only' }));
        expect(view.dispatches.every((dispatch: any) => dispatch.bundle === realpathSync(bundleDir))).toBe(true);
    }, 60000);
    it('refuses review-diff and signoff while the lane is dirty', () => {
        const fixture = createFixtureRepository('dirty-lane');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const dirtyStore = join(temp, 'dirty-lane-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, dirtyStore, undefined, repository);
        call('manager', 'init', 'manager', { projectId: 'dirty-lane-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'dirty-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/dirty-lane',
            priority: 'high',
            budget: 'small',
        });
        const clean = call('worker', 'review-diff', 'worker', { sliceId: 'dirty-slice' });
        expectRawDiff(lanePath, clean);
        const attestation = {
            sliceId: 'dirty-slice',
            baseSha: clean.baseSha,
            headSha: clean.headSha,
            digest: clean.digest,
            reviewedFullDiff: true,
            evidence: 'read full diff',
        };
        writeFileSync(join(lanePath, 'example'), 'dirty\n');
        expect(() => call('worker', 'review-diff', 'worker', { sliceId: 'dirty-slice' })).toThrow('lane must be clean');
        expect(() => call('worker', 'signoff', 'worker', attestation)).toThrow('lane must be clean');
        git(lanePath, 'add', 'example');
        expect(() => call('worker', 'review-diff', 'worker', { sliceId: 'dirty-slice' })).toThrow('lane must be clean');
        expect(() => call('worker', 'signoff', 'worker', attestation)).toThrow('lane must be clean');
        git(lanePath, 'restore', '--source=HEAD', '--staged', '--worktree', 'example');
        const restored = call('worker', 'review-diff', 'worker', { sliceId: 'dirty-slice' });
        expect(restored.baseSha).toBe(clean.baseSha);
        expect(restored.headSha).toBe(clean.headSha);
        expect(restored.digest).toBe(clean.digest);
        call('worker', 'signoff', 'worker', attestation);
        expect(call('worker', 'resume', 'worker', {}).slices[0].signoff).toMatchObject({
            baseSha: clean.baseSha,
            headSha: clean.headSha,
            digest: clean.digest,
            worker: 'worker',
        });
    }, 60000);
    it('carries exact non-UTF-8 review diff bytes alongside the readable patch', () => {
        const fixture = createFixtureRepository('non-utf8-diff');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const nonUtf8Store = join(temp, 'non-utf8-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, nonUtf8Store, undefined, repository);
        call('manager', 'init', 'manager', { projectId: 'non-utf8-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'non-utf8-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/non-utf8-diff',
            priority: 'high',
            budget: 'small',
        });
        writeFileSync(
            join(lanePath, 'latin1.txt'),
            Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from('\n')])
        );
        git(lanePath, 'add', 'latin1.txt');
        git(lanePath, 'commit', '-m', 'add latin1 bytes');
        const diff = call('worker', 'review-diff', 'worker', { sliceId: 'non-utf8-slice' });
        const raw = rawDiff(lanePath, diff);
        expect(raw.includes(Buffer.from([0xe9]))).toBe(true);
        expect(diff.patchBase64).toBeTypeOf('string');
        expect(Buffer.from(diff.patch, 'utf8').equals(raw)).toBe(false);
        expect(diff.patch).toContain('\uFFFD');
        const decoded = Buffer.from(diff.patchBase64, 'base64');
        expect(decoded.equals(raw)).toBe(true);
        expect(decoded.includes(Buffer.from([0xe9]))).toBe(true);
        expect(createHash('sha256').update(decoded).digest('hex')).toBe(diff.digest);
        expectRawDiff(lanePath, diff);
        call('worker', 'signoff', 'worker', {
            sliceId: 'non-utf8-slice',
            baseSha: diff.baseSha,
            headSha: diff.headSha,
            digest: diff.digest,
            reviewedFullDiff: true,
            evidence: 'reviewed exact bytes',
        });
        expect(call('worker', 'resume', 'worker', {}).slices[0].signoff.digest).toBe(diff.digest);
    }, 60000);
    it('refuses mismatched bundle bindings and escaping generated artifacts', () => {
        const fixture = createFixtureRepository('bundle-validation');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const bundleStore = join(temp, 'bundle-validation-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, bundleStore, undefined, repository);
        call('manager', 'init', 'manager', { projectId: 'bundle-validation-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'bundle-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/bundle-validation',
            priority: 'high',
            budget: 'small',
        });
        const range = call('worker', 'review-diff', 'worker', { sliceId: 'bundle-slice' });
        const patch = expectRawDiff(lanePath, range);
        call('worker', 'signoff', 'worker', {
            sliceId: 'bundle-slice',
            baseSha: range.baseSha,
            headSha: range.headSha,
            digest: range.digest,
            reviewedFullDiff: true,
            evidence: 'read full diff',
        });
        const pr = 401;
        const bundleDir = join(repository, '.agents', 'review-bundles', `${pr}-${String(range.headSha)}`);
        writeBundle(bundleDir, pr, range, patch);
        expect(
            call('worker', 'blind', 'worker', {
                sliceId: 'bundle-slice',
                headSha: range.headSha,
                stance: 'correctness',
                bundle: bundleDir,
            }).granted
        ).toBe(true);
        const attach = (): void => {
            call('manager', 'attach-pr', 'manager', { sliceId: 'bundle-slice', pr });
        };
        for (const manifest of [
            { baseSha: '0'.repeat(40) },
            { headSha: 'f'.repeat(40) },
            { pr: pr + 1 },
            { baseRefName: 'release' },
        ]) {
            writeBundle(bundleDir, pr, range, patch, { manifest });
            expect(attach).toThrow('bundle does not match lane');
        }
        writeBundle(bundleDir, pr, range, patch);
        const outsideArtifact = join(temp, 'bundle-validation-outside.txt');
        writeFileSync(outsideArtifact, 'outside\n');
        symlinkSync(outsideArtifact, join(bundleDir, 'escape.txt'));
        writeBundle(bundleDir, pr, range, patch, { generated: [...requiredBundleArtifacts, 'escape.txt'] });
        expect(attach).toThrow('invalid manifest');
        rmSync(join(bundleDir, 'escape.txt'));
        writeFileSync(join(bundleDir, 'ordinary.txt'), 'ordinary\n');
        writeBundle(bundleDir, pr, range, patch, { generated: [...requiredBundleArtifacts, 'ordinary.txt'] });
        attach();
        const view = call('worker', 'resume', 'worker', {});
        expect(view.slices[0].pr).toBe(pr);
        expect(view.dispatches[0].bundle).toBe(realpathSync(bundleDir));
        const canonicalCopy = join(temp, 'bundle-validation-canonical-copy');
        cpSync(bundleDir, canonicalCopy, { recursive: true });
        expect(realpathSync(canonicalCopy)).not.toBe(realpathSync(bundleDir));
        const boundRevision = readLatestStore(bundleStore).revision;
        expect(() =>
            call('worker', 'blind', 'worker', {
                sliceId: 'bundle-slice',
                headSha: range.headSha,
                stance: 'security',
                bundle: canonicalCopy,
            })
        ).toThrow('bundle is not the canonical protected review bundle');
        expect(readLatestStore(bundleStore).revision).toBe(boundRevision);
    }, 60000);
    it('refuses role and authority violations without changing stored state', () => {
        const fixture = createFixtureRepository('authority');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const authorityStore = join(temp, 'authority-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, authorityStore, undefined, repository);
        const revision = (): number => readLatestStore(authorityStore).revision;
        const expectRefusal = (role: string, action: string, actor: string, input: object, message: string): void => {
            const before = revision();
            expect(() => call(role, action, actor, input)).toThrow(message);
            expect(revision()).toBe(before);
        };
        call('manager', 'init', 'manager', { projectId: 'authority-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'authority-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/authority',
            priority: 'high',
            budget: 'small',
        });
        const range = call('worker', 'review-diff', 'worker', { sliceId: 'authority-slice' });
        expectRawDiff(lanePath, range);
        call('worker', 'signoff', 'worker', {
            sliceId: 'authority-slice',
            baseSha: range.baseSha,
            headSha: range.headSha,
            digest: range.digest,
            reviewedFullDiff: true,
            evidence: 'read full diff',
        });
        const completion = { sliceId: 'authority-slice', decision: 'complete', evidence: 'validated' };
        expectRefusal(
            'manager',
            'review-diff',
            'manager',
            { sliceId: 'authority-slice' },
            'only assigned worker can review'
        );
        expectRefusal(
            'worker',
            'review-diff',
            'intruder',
            { sliceId: 'authority-slice' },
            'only assigned worker can review'
        );
        expectRefusal('lead', 'complete', 'lead', completion, 'only worker can complete');
        expectRefusal('worker', 'complete', 'intruder', completion, 'only worker can complete');
        expectRefusal('manager', 'resume', 'intruder', {}, 'not project manager');
        const newSlice = {
            sliceId: 'new-slice',
            worker: 'worker-two',
            lead: 'lead-two',
            coder: 'coder-two',
            lane: lanePath,
            branch: 'feat/authority',
            priority: 'high',
            budget: 'small',
        };
        expectRefusal('worker', 'register', 'worker', newSlice, 'only manager can register');
        expectRefusal('manager', 'register', 'intruder', newSlice, 'only manager can register');
        expectRefusal(
            'manager',
            'reserve',
            'manager',
            { sliceId: 'authority-slice' },
            'only assigned worker can reserve'
        );
        expectRefusal(
            'worker',
            'reserve',
            'intruder',
            { sliceId: 'authority-slice' },
            'only assigned worker can reserve'
        );
        expectRefusal('worker', 'attach-pr', 'worker', { sliceId: 'authority-slice', pr: 900 }, 'invalid PR binding');
        expectRefusal(
            'manager',
            'attach-pr',
            'intruder',
            { sliceId: 'authority-slice', pr: 900 },
            'invalid PR binding'
        );
        const priority = { sliceId: 'authority-slice', priority: 'low', budget: 'small' };
        expectRefusal('worker', 'prioritize', 'worker', priority, 'only manager can prioritize');
        expectRefusal('manager', 'prioritize', 'intruder', priority, 'only manager can prioritize');
        expectRefusal(
            'manager',
            'register',
            'manager',
            {
                sliceId: 'authority-slice',
                worker: 'worker',
                lead: 'lead',
                coder: 'coder',
                lane: lanePath,
                branch: 'feat/authority',
                priority: 'high',
                budget: 'small',
            },
            'slice exists'
        );
        expectRefusal(
            'manager',
            'register',
            'manager',
            { ...newSlice, sliceId: 'missing-dependency-slice', dependencies: ['not-registered'] },
            'unknown dependency'
        );
        const brief = {
            sliceId: 'authority-slice',
            id: 'authority-brief',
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
        };
        call('worker', 'handoff', 'worker', brief);
        expectRefusal('worker', 'handoff', 'worker', brief, 'handoff ID exists');
        const blind = call('worker', 'blind', 'worker', {
            sliceId: 'authority-slice',
            headSha: range.headSha,
            stance: 'missing-head',
            bundle: temp,
        });
        expect(blind.granted).toBe(true);
        editLatestStore(authorityStore, (tree) => {
            delete tree.dispatches[blind.ticket.id].headSha;
        });
        expectRefusal(
            'worker',
            'record-dispatch',
            'worker',
            {
                sliceId: 'authority-slice',
                id: blind.ticket.id,
                outcome: 'session',
                sessionId: 'missing-head-session',
                model: 'fixture-model',
            },
            'blind ticket missing head'
        );
    }, 60000);
    it('refuses lanes whose registered branch or author lock does not match', () => {
        const fixture = createFixtureRepository('worktree-fence');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const fenceStore = join(temp, 'worktree-fence-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, fenceStore, undefined, repository);
        const revision = (): number => readLatestStore(fenceStore).revision;
        call('manager', 'init', 'manager', { projectId: 'worktree-fence-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'fence-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/worktree-fence',
            priority: 'high',
            budget: 'small',
        });
        expectRawDiff(lanePath, call('worker', 'review-diff', 'worker', { sliceId: 'fence-slice' }));
        call('manager', 'register', 'manager', {
            sliceId: 'wrong-branch',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/not-this-lane',
            priority: 'high',
            budget: 'small',
        });
        let before = revision();
        expect(() => call('worker', 'review-diff', 'worker', { sliceId: 'wrong-branch' })).toThrow(
            'lane is not registered with the expected branch and author lock'
        );
        expect(revision()).toBe(before);
        git(repository, 'worktree', 'unlock', lanePath);
        before = revision();
        expect(() => call('worker', 'review-diff', 'worker', { sliceId: 'fence-slice' })).toThrow(
            'lane is not registered with the expected branch and author lock'
        );
        expect(revision()).toBe(before);
        git(repository, 'worktree', 'lock', '--reason', 'active:some-other-lane', lanePath);
        before = revision();
        expect(() => call('worker', 'review-diff', 'worker', { sliceId: 'fence-slice' })).toThrow(
            'lane is not registered with the expected branch and author lock'
        );
        expect(revision()).toBe(before);
        git(repository, 'worktree', 'unlock', lanePath);
        git(repository, 'worktree', 'lock', '--reason', 'active:sourdaw-author', lanePath);
        expectRawDiff(lanePath, call('worker', 'review-diff', 'worker', { sliceId: 'fence-slice' }));
        call('manager', 'register', 'manager', {
            sliceId: 'primary-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: repository,
            branch: 'main',
            priority: 'high',
            budget: 'small',
        });
        const gitBinary = spawnSync('which', ['git'], { encoding: 'utf8' });
        if (gitBinary.status !== 0) {
            throw new Error('git executable missing');
        }
        const realGit = gitBinary.stdout.trim();
        const fakeBin = join(temp, 'worktree-fence-bin');
        mkdirSync(fakeBin);
        writeFileSync(
            join(fakeBin, 'git'),
            [
                '#!/bin/sh',
                'if [ "$1" = "-C" ]; then',
                '    lane="$2"',
                '    shift 2',
                '    if [ "$1" = "symbolic-ref" ] && [ "$FAKE_WRONG_SYMBOLIC_REF" = "1" ]; then',
                "        printf 'wrong-branch\\n'",
                '        exit 0',
                '    fi',
                '    if [ "$1" = "worktree" ] && [ "$2" = "list" ] && [ "$3" = "--porcelain" ]; then',
                `        '${realGit}' -C "$lane" "$@" | awk 'BEGIN{done=0} /^branch / && !done {print; print "locked active:sourdaw-author"; done=1; next} {print}'`,
                '        exit $?',
                '    fi',
                `    exec '${realGit}' -C "$lane" "$@"`,
                'fi',
                `exec '${realGit}' "$@"`,
                '',
            ].join('\n'),
            { mode: 0o755 }
        );
        before = revision();
        expect(() =>
            cli(
                'worker',
                'review-diff',
                'worker',
                { sliceId: 'primary-slice' },
                fenceStore,
                { PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
                repository
            )
        ).toThrow('wrong lane branch or primary');
        expect(revision()).toBe(before);
        before = revision();
        expect(() =>
            cli(
                'worker',
                'review-diff',
                'worker',
                { sliceId: 'fence-slice' },
                fenceStore,
                { PATH: `${fakeBin}:${process.env.PATH ?? ''}`, FAKE_WRONG_SYMBOLIC_REF: '1' },
                repository
            )
        ).toThrow('wrong lane branch or primary');
        expect(revision()).toBe(before);
    }, 60000);
    it('keeps pre-PR blind tickets provisional until a canonical bundle is bound', () => {
        const fixture = createFixtureRepository('blind-provisional');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const provisionalStore = join(temp, 'blind-provisional-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, provisionalStore, undefined, repository);
        const revision = (): number => readLatestStore(provisionalStore).revision;
        call('manager', 'init', 'manager', { projectId: 'blind-provisional-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'provisional-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/blind-provisional',
            priority: 'high',
            budget: 'small',
        });
        const range = call('worker', 'review-diff', 'worker', { sliceId: 'provisional-slice' });
        const patch = expectRawDiff(lanePath, range);
        call('worker', 'signoff', 'worker', {
            sliceId: 'provisional-slice',
            baseSha: range.baseSha,
            headSha: range.headSha,
            digest: range.digest,
            reviewedFullDiff: true,
            evidence: 'read full diff',
        });
        const ticket = call('worker', 'blind', 'worker', {
            sliceId: 'provisional-slice',
            headSha: range.headSha,
            stance: 'correctness',
            bundle: temp,
        }).ticket;
        expect(ticket.status).toBe('pending');
        let before = revision();
        expect(() =>
            call('worker', 'record-dispatch', 'worker', {
                sliceId: 'provisional-slice',
                id: ticket.id,
                outcome: 'session',
                sessionId: 'pre-pr-session',
                model: 'fixture-model',
            })
        ).toThrow('blind dispatch requires a bound PR');
        expect(revision()).toBe(before);
        expect(readLatestStore(provisionalStore).dispatches[ticket.id]).toMatchObject({ status: 'pending' });
        editLatestStore(provisionalStore, (tree) => {
            const dispatch = tree.dispatches[ticket.id];
            dispatch.status = 'session';
            dispatch.session = { id: 'legacy-session', headSha: range.headSha };
            dispatch.model = 'fixture-model';
        });
        const pr = 701;
        const canonical = join(repository, '.agents', 'review-bundles', `${pr}-${String(range.headSha)}`);
        writeBundle(canonical, pr, range, patch);
        before = revision();
        expect(() => call('manager', 'attach-pr', 'manager', { sliceId: 'provisional-slice', pr })).toThrow(
            'used blind ticket is not the canonical protected review bundle'
        );
        expect(revision()).toBe(before);
        let state = readLatestStore(provisionalStore);
        expect(state.slices['provisional-slice'].pr).toBeUndefined();
        expect(state.dispatches[ticket.id]).toMatchObject({
            status: 'session',
            session: { id: 'legacy-session', headSha: range.headSha },
            bundle: realpathSync(temp),
        });
        editLatestStore(provisionalStore, (tree) => {
            const dispatch = tree.dispatches[ticket.id];
            dispatch.status = 'pending';
            delete dispatch.session;
            delete dispatch.model;
        });
        call('manager', 'attach-pr', 'manager', { sliceId: 'provisional-slice', pr });
        state = readLatestStore(provisionalStore);
        expect(state.slices['provisional-slice'].pr).toBe(pr);
        expect(state.dispatches[ticket.id].bundle).toBe(realpathSync(canonical));
        editLatestStore(provisionalStore, (tree) => {
            tree.dispatches[ticket.id].bundle = temp;
        });
        before = revision();
        expect(() =>
            call('worker', 'record-dispatch', 'worker', {
                sliceId: 'provisional-slice',
                id: ticket.id,
                outcome: 'session',
                sessionId: 'bound-session',
                model: 'fixture-model',
            })
        ).toThrow('bundle is not the canonical protected review bundle');
        expect(revision()).toBe(before);
        editLatestStore(provisionalStore, (tree) => {
            tree.dispatches[ticket.id].bundle = realpathSync(canonical);
        });
        call('worker', 'record-dispatch', 'worker', {
            sliceId: 'provisional-slice',
            id: ticket.id,
            outcome: 'session',
            sessionId: 'bound-session',
            model: 'fixture-model',
        });
        expect(readLatestStore(provisionalStore).dispatches[ticket.id]).toMatchObject({
            status: 'session',
            session: { id: 'bound-session', headSha: range.headSha },
            model: 'fixture-model',
            bundle: realpathSync(canonical),
        });
    }, 60000);
    it('retains retired blind sessions across a new head and refuses session reuse', () => {
        const fixture = createFixtureRepository('retired-session');
        const repository = fixture.repository;
        const lanePath = fixture.worktree;
        const retiredStore = join(temp, 'retired-session-store');
        const call = (role: string, action: string, actor: string, input: object): any =>
            cli(role, action, actor, input, retiredStore, undefined, repository);
        const revision = (): number => readLatestStore(retiredStore).revision;
        call('manager', 'init', 'manager', { projectId: 'retired-session-project' });
        call('manager', 'register', 'manager', {
            sliceId: 'retired-slice',
            worker: 'worker',
            lead: 'lead',
            coder: 'coder',
            lane: lanePath,
            branch: 'feat/retired-session',
            priority: 'high',
            budget: 'small',
        });
        const first = call('worker', 'review-diff', 'worker', { sliceId: 'retired-slice' });
        const firstPatch = expectRawDiff(lanePath, first);
        call('worker', 'signoff', 'worker', {
            sliceId: 'retired-slice',
            baseSha: first.baseSha,
            headSha: first.headSha,
            digest: first.digest,
            reviewedFullDiff: true,
            evidence: 'read full diff',
        });
        const pr = 702;
        const firstBundle = join(repository, '.agents', 'review-bundles', `${pr}-${String(first.headSha)}`);
        writeBundle(firstBundle, pr, first, firstPatch);
        call('manager', 'attach-pr', 'manager', { sliceId: 'retired-slice', pr });
        const sessionTicket = call('worker', 'blind', 'worker', {
            sliceId: 'retired-slice',
            headSha: first.headSha,
            stance: 'correctness',
            bundle: firstBundle,
        }).ticket;
        call('worker', 'record-dispatch', 'worker', {
            sliceId: 'retired-slice',
            id: sessionTicket.id,
            outcome: 'session',
            sessionId: 'reused-session',
            model: 'fixture-model',
        });
        const pendingTicket = call('worker', 'blind', 'worker', {
            sliceId: 'retired-slice',
            headSha: first.headSha,
            stance: 'security',
            bundle: firstBundle,
        }).ticket;
        expect(call('worker', 'resume', 'worker', {}).dispatches).toHaveLength(2);
        writeFileSync(join(lanePath, 'example'), 'second head\n');
        git(lanePath, 'add', 'example');
        git(lanePath, 'commit', '-m', 'second head');
        const second = call('worker', 'review-diff', 'worker', { sliceId: 'retired-slice' });
        const secondPatch = expectRawDiff(lanePath, second);
        call('worker', 'signoff', 'worker', {
            sliceId: 'retired-slice',
            baseSha: second.baseSha,
            headSha: second.headSha,
            digest: second.digest,
            reviewedFullDiff: true,
            evidence: 'read second full diff',
        });
        let state = readLatestStore(retiredStore);
        expect(state.dispatches[sessionTicket.id]).toMatchObject({
            retired: true,
            status: 'session',
            session: { id: 'reused-session', headSha: first.headSha },
            bundle: realpathSync(firstBundle),
        });
        expect(state.dispatches[pendingTicket.id]).toMatchObject({ retired: true, status: 'pending' });
        expect(call('worker', 'resume', 'worker', {}).dispatches).toEqual([]);
        let before = revision();
        expect(() =>
            call('worker', 'record-dispatch', 'worker', {
                sliceId: 'retired-slice',
                id: pendingTicket.id,
                outcome: 'session',
                sessionId: 'retired-ticket-session',
                model: 'fixture-model',
            })
        ).toThrow('ticket not pending for owner');
        expect(revision()).toBe(before);
        const secondBundle = join(repository, '.agents', 'review-bundles', `${pr}-${String(second.headSha)}`);
        writeBundle(secondBundle, pr, second, secondPatch);
        const newTicket = call('worker', 'blind', 'worker', {
            sliceId: 'retired-slice',
            headSha: second.headSha,
            stance: 'security',
            bundle: secondBundle,
        }).ticket;
        expect(newTicket.status).toBe('pending');
        before = revision();
        expect(() =>
            call('worker', 'record-dispatch', 'worker', {
                sliceId: 'retired-slice',
                id: newTicket.id,
                outcome: 'session',
                sessionId: 'reused-session',
                model: 'fixture-model',
            })
        ).toThrow('session reused');
        expect(revision()).toBe(before);
        state = readLatestStore(retiredStore);
        expect(state.dispatches[sessionTicket.id]).toMatchObject({
            retired: true,
            status: 'session',
            session: { id: 'reused-session', headSha: first.headSha },
        });
        expect(state.dispatches[newTicket.id].status).toBe('pending');
        expect(call('worker', 'resume', 'worker', {}).dispatches.map((dispatch: any) => dispatch.id)).toEqual([
            newTicket.id,
        ]);
    }, 60000);
});
