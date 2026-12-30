import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { AUTHOR_BOT_NODE_ID, createGhSession } from '../githubAppIdentity.ts';
import { readGuardFailureReceipt, type GuardFailureReceipt } from '../prContract.ts';
import { parsePublishLaneArgs, readyLanePullRequest, runPublishLaneCli, shellPort } from '../publishLane.ts';
import {
    MARK_PULL_REQUEST_READY_MUTATION,
    type BranchPullRequestReadiness,
    type MarkedPullRequestReady,
} from '../pullRequestReadiness.ts';
import { writeGuardFailureReceipt } from '../resourceGuard.ts';
import { trustedDependencyPaths } from '../trusted-github/command-closures.ts';

import {
    launcherFixtureOrigin,
    publishLauncherOrigin,
    writeLocalLauncher,
    writeTrustedLauncherRuntime,
} from './fixtures/trustedLauncherOrigin.ts';
import {
    CLEANUP_LANE,
    ISSUE_LANE,
    LEGACY_BRANCH,
    LEGACY_LANE,
    PRIMARY_ROOT,
    addLockedLane,
    fakePort,
    fixtureGit,
    initializeRepository,
    runTrustedLanePublish,
    worktree,
    type FakeInput,
} from './helpers/publishLaneFixtures.ts';

describe('draft-to-ready transition (--ready)', () => {
    const READY_HEAD = 'a'.repeat(40);
    const READY_OTHER = 'b'.repeat(40);
    const READY_BASE = 'c'.repeat(40);
    const READY_PR_ID = 'PR_kwDO5491Draft';

    function readinessRow(overrides: Partial<BranchPullRequestReadiness> = {}): BranchPullRequestReadiness {
        return {
            number: 77,
            id: READY_PR_ID,
            state: 'open',
            merged: false,
            isDraft: true,
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorType: 'Bot',
            authorLogin: 'hplovecraft208[bot]',
            headRefName: 'agent/12/work',
            headSha: READY_HEAD,
            baseRefName: 'main',
            ...overrides,
        };
    }

    function readyPort(
        input: FakeInput & {
            rows?: BranchPullRequestReadiness[];
            marked?: MarkedPullRequestReady;
        } = {}
    ) {
        const base = fakePort({
            headSha: READY_HEAD,
            baseSha: READY_BASE,
            remoteRead: { kind: 'present', sha: READY_HEAD },
            authorModel: null,
            ...input,
        });
        base.port.readBranchPullRequests = (branch) => {
            base.calls.push(`readBranchPrs:${branch}`);
            return input.rows ?? [readinessRow()];
        };
        base.port.markPullRequestReady = (pullRequestId, number) => {
            base.calls.push(`markReady:${pullRequestId}:${number}`);
            return (
                input.marked ?? {
                    id: pullRequestId,
                    number,
                    state: 'OPEN',
                    isDraft: false,
                    headRefName: 'agent/12/work',
                    headRefOid: READY_HEAD,
                    baseRefName: 'main',
                }
            );
        };
        return base;
    }

    it('parses --ready exclusively and documents it in --help', async () => {
        expect(parsePublishLaneArgs(['12', '--ready'])).toEqual({ issue: 12, ready: true, help: false });
        expect(parsePublishLaneArgs(['--lane', CLEANUP_LANE, '--ready'])).toEqual({
            lanePath: CLEANUP_LANE,
            ready: true,
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--ready', '--ready'])).toThrow(/usage/);
        for (const forbidden of [
            ['--relates'],
            ['--title', 'fix(a): b'],
            ['--summary', 'text'],
            ['--test', 'steps'],
            ['--model', 'glm-5.3'],
            ['--milestone', 'v1.0'],
            ['--project', 'Roadmap'],
            ['--label', 'bug'],
        ]) {
            expect(() => parsePublishLaneArgs(['12', '--ready', ...forbidden])).toThrow(
                /--ready cannot be combined with body, title, or metadata flags/
            );
        }
        expect(() => parsePublishLaneArgs(['--adopt-pr', '12', '--ready'])).toThrow(/usage/);

        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await expect(runPublishLaneCli(['--help'])).resolves.toBe(0);
            expect(log.mock.calls.flat().join('\n')).toContain(
                'pnpm lane:publish <issue-number | --lane <absolute-path>> --ready'
            );
        } finally {
            log.mockRestore();
        }
    });

    it('marks an owned draft PR ready with zero push or metadata writes even without an author model', () => {
        const f = readyPort({ behind: 5, ahead: 1 });
        expect(readyLanePullRequest(12, f.port)).toBe(77);
        expect(f.calls.filter((call) => call.startsWith('markReady:'))).toEqual([`markReady:${READY_PR_ID}:77`]);
        for (const forbiddenPrefix of [
            'push:',
            'create:',
            'edit:',
            'label:',
            'metaEdit:',
            'projectEdit:',
            'saveModel:',
            'issueView:',
            'projectList',
            'prProjects:',
        ]) {
            expect(f.calls.some((call) => call.startsWith(forbiddenPrefix))).toBe(false);
        }
    });

    it('replays idempotently with zero mutations when the PR is already ready', () => {
        const f = readyPort({ rows: [readinessRow({ isDraft: false })] });
        expect(readyLanePullRequest(12, f.port)).toBe(77);
        expect(f.calls.some((call) => call.startsWith('markReady:'))).toBe(false);
        expect(f.calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(f.calls.some((call) => call.startsWith('edit:'))).toBe(false);
        expect(f.logs).toContain(`pull request #77 is already ready for review at ${READY_HEAD}`);
    });

    it('verifies stacked draft parent base and legacy lane ownership', () => {
        const stacked = readyPort({
            rows: [readinessRow({ baseRefName: 'feat/parent' })],
            marked: {
                id: READY_PR_ID,
                number: 77,
                state: 'OPEN',
                isDraft: false,
                headRefName: 'agent/12/work',
                headRefOid: READY_HEAD,
                baseRefName: 'feat/parent',
            },
        });
        stacked.port.stackBase = () => ({
            branch: 'feat/parent',
            head: READY_BASE,
            parentNumber: 11,
            parentState: 'OPEN',
            parentHead: READY_BASE,
        });
        expect(readyLanePullRequest(12, stacked.port)).toBe(77);

        const legacyTree = worktree({ path: LEGACY_LANE, branch: LEGACY_BRANCH });
        const legacy = readyPort({
            trees: [worktree({ path: PRIMARY_ROOT, branch: 'main', locked: false }), legacyTree],
            cwd: LEGACY_LANE,
            existing: 77,
            rows: [readinessRow({ headRefName: LEGACY_BRANCH })],
            marked: {
                id: READY_PR_ID,
                number: 77,
                state: 'OPEN',
                isDraft: false,
                headRefName: LEGACY_BRANCH,
                headRefOid: READY_HEAD,
                baseRefName: 'main',
            },
        });
        legacy.port.adoptionRecord = () => {
            throw new Error('invalid adopted branch');
        };
        expect(readyLanePullRequest(undefined, legacy.port)).toBe(77);

        const foreignLegacy = readyPort({
            trees: [worktree({ path: PRIMARY_ROOT, branch: 'main', locked: false }), legacyTree],
            cwd: LEGACY_LANE,
            existing: 77,
            rows: [readinessRow({ headRefName: LEGACY_BRANCH, authorNodeId: 'BOT_foreign', authorLogin: 'other' })],
        });
        foreignLegacy.port.adoptionRecord = () => {
            throw new Error('invalid adopted branch');
        };
        expect(() => readyLanePullRequest(undefined, foreignLegacy.port)).toThrow(/other \(Bot:BOT_foreign\)/);
    });

    it('refuses authorization drift, missing ports, and unsafe lane states', () => {
        const missing = fakePort({ headSha: READY_HEAD, baseSha: READY_BASE });
        expect(() => readyLanePullRequest(12, missing.port)).toThrow(/requires branch pull-request read/);

        const mismatchedLane = readyPort();
        expect(() =>
            readyLanePullRequest(12, mismatchedLane.port, {
                lanePath: CLEANUP_LANE,
                branch: 'agent/12/work',
                legacy: false,
                permissionClass: 'ordinary',
                headSha: READY_HEAD,
                baseSha: READY_BASE,
            })
        ).toThrow(/publishing lane changed/);

        const mismatchedHead = readyPort();
        expect(() =>
            readyLanePullRequest(12, mismatchedHead.port, {
                lanePath: ISSUE_LANE,
                branch: 'agent/12/work',
                legacy: false,
                permissionClass: 'ordinary',
                headSha: READY_OTHER,
                baseSha: READY_BASE,
            })
        ).toThrow(/HEAD changed/);

        const mismatchedBase = readyPort();
        expect(() =>
            readyLanePullRequest(12, mismatchedBase.port, {
                lanePath: ISSUE_LANE,
                branch: 'agent/12/work',
                legacy: false,
                permissionClass: 'ordinary',
                headSha: READY_HEAD,
                baseSha: READY_OTHER,
            })
        ).toThrow(/GitHub main moved during authorization/);
    });

    it('wires shellPort REST and GraphQL readiness commands through the author GH_TOKEN', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-shell-ready-'));
        const ghLog = join(root, 'gh-calls.jsonl');
        const graphqlErrorFile = join(root, 'graphql-error');
        const fakeGh = join(root, 'gh');
        const session = createGhSession('ghs_author_token', { PATH: process.env.PATH });
        try {
            writeFileSync(
                fakeGh,
                [
                    '#!/usr/bin/env node',
                    "import { appendFileSync, existsSync } from 'node:fs';",
                    'const args = process.argv.slice(2);',
                    `appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                    "if (args[0] === 'api' && args[1] === '--paginate') {",
                    `    console.log(JSON.stringify([[{ number: 77, node_id: ${JSON.stringify(READY_PR_ID)}, state: 'open', draft: true, merged_at: null, user: { node_id: ${JSON.stringify(AUTHOR_BOT_NODE_ID)}, type: 'Bot', login: 'hplovecraft208[bot]' }, head: { ref: 'agent/12/work', sha: ${JSON.stringify(READY_HEAD)}, repo: { full_name: 'jcosta33/sourdaw' } }, base: { ref: 'main', repo: { full_name: 'jcosta33/sourdaw' } } }]]));`,
                    "} else if (args[0] === 'api' && args[1] === 'graphql') {",
                    `    const payload = { data: { markPullRequestReadyForReview: { pullRequest: { id: ${JSON.stringify(READY_PR_ID)}, number: 77, state: 'OPEN', isDraft: false, headRefName: 'agent/12/work', headRefOid: ${JSON.stringify(READY_HEAD)}, baseRefName: 'main' } } } };`,
                    `    if (existsSync(${JSON.stringify(graphqlErrorFile)})) { payload.errors = [{ message: 'boom' }]; }`,
                    '    console.log(JSON.stringify(payload));',
                    '} else { process.exit(1); }',
                    '',
                ].join('\n')
            );
            chmodSync(fakeGh, 0o700);
            const port = shellPort(session, root, root, { git: 'git', gh: fakeGh });
            expect(port.readBranchPullRequests?.('agent/12/work')).toEqual([readinessRow()]);
            expect(port.markPullRequestReady?.(READY_PR_ID, 77)).toEqual({
                id: READY_PR_ID,
                number: 77,
                state: 'OPEN',
                isDraft: false,
                headRefName: 'agent/12/work',
                headRefOid: READY_HEAD,
                baseRefName: 'main',
            });
            const calls: unknown[] = readFileSync(ghLog, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
            expect(calls[0]).toEqual({
                token: 'ghs_author_token',
                args: [
                    'api',
                    '--paginate',
                    '--slurp',
                    `repos/jcosta33/sourdaw/pulls?state=all&head=${encodeURIComponent('jcosta33:agent/12/work')}&per_page=100`,
                ],
            });
            expect(calls[1]).toEqual({
                token: 'ghs_author_token',
                args: [
                    'api',
                    'graphql',
                    '-f',
                    `query=${MARK_PULL_REQUEST_READY_MUTATION}`,
                    '-f',
                    `pullRequestId=${READY_PR_ID}`,
                ],
            });
            writeFileSync(graphqlErrorFile, '1');
            expect(() => port.markPullRequestReady?.(READY_PR_ID, 77)).toThrow(/invalid GraphQL envelope/);
        } finally {
            session.dispose();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('guard receipt diagnostics: marks ready through the protected launcher and replays without pushing', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-ready-launcher-'));
        const primary = join(fixtureRoot, 'primary');
        const authorizedLane = join(fixtureRoot, 'authorized-lane');
        const bin = join(fixtureRoot, 'bin');
        const pushLog = join(fixtureRoot, 'push.log');
        const prWriteLog = join(fixtureRoot, 'pr-write.log');
        const readyLog = join(fixtureRoot, 'ready.log');
        const ghCallsLog = join(fixtureRoot, 'gh-calls.jsonl');
        const stateFile = join(fixtureRoot, 'draft-state.json');
        try {
            initializeRepository(primary);
            mkdirSync(join(primary, 'scripts'), { recursive: true });
            for (const path of trustedDependencyPaths('lane:publish')) {
                mkdirSync(dirname(join(primary, path)), { recursive: true });
                const fixtureSource = readFileSync(join(import.meta.dirname, '../..', path), 'utf8');
                let fetchFixture = '';
                if (path === 'scripts/githubAppIdentity.ts') {
                    fetchFixture =
                        '\nglobalThis.fetch = async (url, init = {}) => {\n' +
                        "  if (String(url).endsWith('/access_tokens')) { const body = JSON.parse(String(init.body)); return new Response(JSON.stringify({ token: 'ghs_minted', permissions: body.permissions }), { status: 201 }); }\n" +
                        "  if (String(url).endsWith('/app')) return new Response(JSON.stringify({ slug: 'renamed-author' }), { status: 200 });\n" +
                        "  if (String(url).includes('/users/')) return new Response(JSON.stringify({ login: 'renamed-author[bot]', node_id: 'BOT_kgDOEv71mA', type: 'Bot' }), { status: 200 });\n" +
                        "  return new Response('{}', { status: 404 });\n" +
                        '};\n';
                }
                writeFileSync(join(primary, path), fixtureSource + fetchFixture);
            }
            writeLocalLauncher(
                join(primary, 'scripts', 'trustedGithubWriteBootstrap.ts'),
                launcherFixtureOrigin(primary)
            );
            writeTrustedLauncherRuntime(primary);
            writeFileSync(
                join(primary, 'package.json'),
                JSON.stringify({
                    type: 'module',
                    private: true,
                    scripts: { 'lane:publish': 'node scripts/trustedGithubWriteBootstrap.ts lane:publish' },
                })
            );
            fixtureGit(primary, ['add', '.']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: trusted ready']);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
            publishLauncherOrigin((args) => fixtureGit(primary, args), launcherFixtureOrigin(primary));
            const fixtureBase = fixtureGit(primary, ['rev-parse', 'HEAD']);
            const authorizedHead = addLockedLane(primary, authorizedLane, 'fix/12/ready-lane', 'ready.txt');
            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: 'authorized-lane',
                branch: 'fix/12/ready-lane',
                headSha: authorizedHead,
                failedAt: '2026-12-28T00:00:00.000Z',
                reason: 'monitor',
                command: 'pnpm',
                args: ['test:run'],
                profile: 'focused',
                peakRssBytes: 100,
                maxRssBytes: 200,
                durationMs: 1000,
            };
            writeGuardFailureReceipt(primary, receipt);
            const receiptPath = join(primary, '.agents/guard-failures/authorized-lane.json');
            const receiptBytes = readFileSync(receiptPath);
            expect(readGuardFailureReceipt(primary, 'authorized-lane')).toEqual(receipt);
            const { privateKey } = generateKeyPairSync('rsa', {
                modulusLength: 2048,
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
                publicKeyEncoding: { type: 'spki', format: 'pem' },
            });
            writeFileSync(
                join(primary, '.env.sourdaw-author'),
                'SOURDAW_GITHUB_APP_ID=1\n' +
                    'SOURDAW_GITHUB_APP_INSTALLATION_ID=1\n' +
                    `SOURDAW_GITHUB_APP_PRIVATE_KEY="${privateKey.replaceAll('\n', '\\n')}"\n`
            );
            writeFileSync(stateFile, JSON.stringify({ draft: true }));

            mkdirSync(bin);
            const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
            const gitWrapper = join(bin, 'git');
            writeFileSync(
                gitWrapper,
                [
                    '#!/usr/bin/env node',
                    "import { appendFileSync, writeFileSync } from 'node:fs';",
                    "import { join } from 'node:path';",
                    "import { spawnSync } from 'node:child_process';",
                    'const args = process.argv.slice(2);',
                    `const launcherOrigin = args.includes(${JSON.stringify(pathToFileURL(launcherFixtureOrigin(primary)).href)});`,
                    "if (args.includes('fetch') && !launcherOrigin) {",
                    "    const gitDirArg = args.find((arg) => arg.startsWith('--git-dir='));",
                    `    if (gitDirArg) writeFileSync(join(gitDirArg.slice('--git-dir='.length), 'FETCH_HEAD'), ${JSON.stringify(`${fixtureBase}\t\tbranch 'main' of https://github.com/jcosta33/sourdaw.git\n`)});`,
                    '    process.exit(0);',
                    '}',
                    "if (args.includes('ls-remote') && !launcherOrigin) {",
                    `    console.log(${JSON.stringify(`${authorizedHead}\trefs/heads/fix/12/ready-lane`)});`,
                    '    process.exit(0);',
                    '}',
                    "if (args.includes('push')) {",
                    `    appendFileSync(${JSON.stringify(pushLog)}, args.join(' ') + '\\n');`,
                    '    process.exit(1);',
                    '}',
                    `const result = spawnSync(${JSON.stringify(systemGit)}, args, { stdio: ['inherit', 'inherit', 'pipe'], env: process.env });`,
                    'if (result.stderr) process.stderr.write(result.stderr);',
                    'process.exit(result.status ?? 1);',
                    '',
                ].join('\n')
            );
            chmodSync(gitWrapper, 0o700);
            const ghWrapper = join(bin, 'gh');
            writeFileSync(
                ghWrapper,
                [
                    '#!/usr/bin/env node',
                    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
                    'const args = process.argv.slice(2);',
                    "if (args[0] === 'repo') console.log('jcosta33/sourdaw');",
                    "else if (args[0] === 'api' && args[1] === '--paginate') {",
                    `    appendFileSync(${JSON.stringify(ghCallsLog)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                    `    const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));`,
                    `    console.log(JSON.stringify([[{ number: 91, node_id: ${JSON.stringify(READY_PR_ID)}, state: 'open', draft: state.draft, merged_at: null, user: { node_id: ${JSON.stringify(AUTHOR_BOT_NODE_ID)}, type: 'Bot', login: 'hplovecraft208[bot]' }, head: { ref: 'fix/12/ready-lane', sha: ${JSON.stringify(authorizedHead)}, repo: { full_name: 'jcosta33/sourdaw' } }, base: { ref: 'main', repo: { full_name: 'jcosta33/sourdaw' } } }]]));`,
                    "} else if (args[0] === 'api' && args[1] === 'graphql') {",
                    `    appendFileSync(${JSON.stringify(ghCallsLog)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                    `    appendFileSync(${JSON.stringify(readyLog)}, JSON.stringify(args) + '\\n');`,
                    `    writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ draft: false }));`,
                    `    console.log(JSON.stringify({ data: { markPullRequestReadyForReview: { pullRequest: { id: ${JSON.stringify(READY_PR_ID)}, number: 91, state: 'OPEN', isDraft: false, headRefName: 'fix/12/ready-lane', headRefOid: ${JSON.stringify(authorizedHead)}, baseRefName: 'main' } } } }));`,
                    "} else if (args[0] === 'pr' && (args[1] === 'create' || args[1] === 'edit')) {",
                    `    appendFileSync(${JSON.stringify(prWriteLog)}, args.join(' ') + '\\n');`,
                    '    process.exit(1);',
                    '} else { process.exit(1); }',
                    '',
                ].join('\n')
            );
            chmodSync(ghWrapper, 0o700);
            const launcherEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };

            const first = runTrustedLanePublish(primary, ['12', '--ready'], launcherEnv);
            expect(first).toContain('pull request #91 marked ready for review');
            expect(first.trim().split('\n').at(-1)).toBe('91');
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);
            expect(existsSync(pushLog)).toBe(false);
            expect(existsSync(prWriteLog)).toBe(false);
            expect(readFileSync(readyLog, 'utf8').trim().split('\n')).toHaveLength(1);

            const replay = runTrustedLanePublish(primary, ['12', '--ready'], launcherEnv);
            expect(replay).toContain('pull request #91 is already ready for review');
            expect(replay.trim().split('\n').at(-1)).toBe('91');
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);
            expect(existsSync(pushLog)).toBe(false);
            expect(existsSync(prWriteLog)).toBe(false);
            expect(readFileSync(readyLog, 'utf8').trim().split('\n')).toHaveLength(1);
            const ghCalls: unknown[] = readFileSync(ghCallsLog, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
            const restArgs = [
                'api',
                '--paginate',
                '--slurp',
                'repos/jcosta33/sourdaw/pulls?state=all&head=jcosta33%3Afix%2F12%2Fready-lane&per_page=100',
            ];
            expect(ghCalls).toEqual([
                { token: 'ghs_minted', args: restArgs },
                {
                    token: 'ghs_minted',
                    args: [
                        'api',
                        'graphql',
                        '-f',
                        `query=${MARK_PULL_REQUEST_READY_MUTATION}`,
                        '-f',
                        `pullRequestId=${READY_PR_ID}`,
                    ],
                },
                { token: 'ghs_minted', args: restArgs },
            ]);
        } finally {
            rmSync(fixtureRoot, { recursive: true, force: true });
        }
    }, 60_000);
});
