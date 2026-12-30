import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AUTHOR_LOCK_REASON, resolvePrimaryRoot, type GhSession } from '../githubAppIdentity.ts';
import {
    PUBLISH_LANE_TEST_GUIDANCE,
    PUBLISH_LANE_USAGE,
    issueExistsFromLookup,
    issueLookupArgs,
    parsePublishLaneArgs,
    parsePublishWorktrees,
    publishLane,
    resolveAuthorLane,
    runPublishLaneCli,
    shellPort,
    type PublishWorktree,
} from '../publishLane.ts';

import {
    CLEANUP_LANE,
    DEFAULT_SUMMARY,
    ISSUE_LANE,
    PRIMARY_ROOT,
    PRODUCT_SCOPE_PREFIXES_UNDER_TEST,
    TEST_INSTRUCTIONS,
    fakePort,
    fixtureGit,
    otherAuthorLanes,
    refusalMessage,
    worktree,
} from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    it('publishes the lane it is standing in even when other author lanes exist', () => {
        const { port, calls, bodies, logs } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
        });

        expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/cleanup');
        expect(calls.some((call) => call.startsWith('issueExists:'))).toBe(false);
        expect(bodies.at(-1)).not.toContain('Closes #');
        expect(bodies.at(-1)).toContain('### 📌 Related issues & additional notes\nNone.');
        expect(logs.at(-1)).toBe('88');
    });

    it('resolves the lane from a nested subdirectory of the lane', () => {
        const { port, calls } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: `${CLEANUP_LANE}/scripts/__tests__`,
        });

        expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/cleanup');
    });

    it('never matches a lane whose path is only a string prefix of the cwd', () => {
        const foo = worktree({ path: '/repo/.agents/worktrees/agent--foo', branch: 'agent/foo' });
        const fooTwo = worktree({ path: '/repo/.agents/worktrees/agent--foo-2', branch: 'agent/foo-2' });

        expect(resolveAuthorLane(undefined, [foo, fooTwo], '/repo/.agents/worktrees/agent--foo-2')).toEqual({
            path: '/repo/.agents/worktrees/agent--foo-2',
            branch: 'agent/foo-2',
            legacy: false,
        });
        expect(() => resolveAuthorLane(undefined, [foo], '/repo/.agents/worktrees/agent--foo-2')).toThrow(
            /not inside a locked author lane/
        );
    });

    it('picks the innermost lane when one author lane is nested inside another', () => {
        const outer = worktree({ path: '/repo/.agents/worktrees/agent--foo', branch: 'agent/foo' });
        const inner = worktree({ path: '/repo/.agents/worktrees/agent--foo/inner', branch: 'agent/inner' });

        expect(resolveAuthorLane(undefined, [outer, inner], '/repo/.agents/worktrees/agent--foo/inner/src')).toEqual({
            path: '/repo/.agents/worktrees/agent--foo/inner',
            branch: 'agent/inner',
            legacy: false,
        });
    });

    it('measures lane depth on the canonical paths, not the recorded spellings', () => {
        const resolver = (path: string) => (path === '/w' || path.startsWith('/w/') ? `/private${path}` : path);
        const outer = worktree({ path: '/private/w/a', branch: 'agent/outer' });
        const inner = worktree({ path: '/w/a/i', branch: 'agent/inner' });

        expect(resolveAuthorLane(undefined, [outer, inner], '/w/a/i/src', resolver)).toEqual({
            path: '/w/a/i',
            branch: 'agent/inner',
            legacy: false,
        });
    });

    it.each([
        ['there is no locked author lane at all', [] as PublishWorktree[], PRIMARY_ROOT],
        ['the cwd is the primary root', otherAuthorLanes(), PRIMARY_ROOT],
        ['the cwd is outside every lane', otherAuthorLanes(), '/elsewhere/checkout'],
        [
            'the cwd is inside a worktree locked by someone else',
            [
                ...otherAuthorLanes(),
                worktree({
                    path: '/repo/.agents/worktrees/collab-sync-state',
                    branch: 'collab/sync',
                    lockReason: 'active:collab-lane-3',
                }),
            ],
            '/repo/.agents/worktrees/collab-sync-state',
        ],
    ])('refuses to publish without an issue when %s', (_case, trees, cwd) => {
        const { port, calls } = fakePort({ trees, cwd });

        expect(() => publishLane(undefined, port)).toThrow(
            /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses to publish without an issue when the cwd is inside an unlocked worktree with an open pull request', () => {
        // An open pull request alone must never grant push authority: `locked` is the other half
        // of the legacy-candidacy gate, and dropping it would let an unlocked worktree fall to
        // `legacyLockMigrationMessage`, which hands out `git worktree unlock`/`lock` for a
        // worktree that was never locked and never an author lane — the exact misdirection this
        // gate exists to prevent.
        const trees = [
            ...otherAuthorLanes(),
            worktree({
                path: '/repo/.agents/worktrees/scratch',
                branch: 'scratch',
                locked: false,
                lockReason: undefined,
            }),
        ];
        const { port, calls } = fakePort({ trees, cwd: '/repo/.agents/worktrees/scratch', existing: 99 });

        const message = refusalMessage(() => publishLane(undefined, port));
        expect(message).toMatch(
            /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
        );
        expect(message).not.toContain('git worktree unlock');
        expect(message).not.toContain('git worktree lock');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses an author-locked, off-convention branch with no open pull request, naming the branch', () => {
        // Correctly locked (AUTHOR_LOCK_REASON) but off-convention, e.g. a hand-locked release
        // branch or a not-yet-published legacy lane: proves the lock alone is not enough, the open
        // pull request is the actual gate.
        const trees = [...otherAuthorLanes(), worktree({ path: '/repo/release-1-2', branch: 'release/1.2' })];

        expect(() => resolveAuthorLane(undefined, trees, '/repo/release-1-2')).toThrow(/release\/1\.2/);
        expect(() => resolveAuthorLane(undefined, trees, '/repo/release-1-2')).toThrow(/no open pull request/);
    });

    it('resolves symlinked paths on both sides before comparing', () => {
        const resolver = (path: string) => (path.startsWith('/var/') ? `/private${path}` : path);
        const trees = [
            worktree({ path: '/var/lanes/agent--cleanup', branch: 'agent/cleanup' }),
            worktree({ path: '/private/var/lanes/agent--other', branch: 'agent/other' }),
        ];

        expect(resolveAuthorLane(undefined, trees, '/var/lanes/agent--cleanup/scripts', resolver)).toEqual({
            path: '/var/lanes/agent--cleanup',
            branch: 'agent/cleanup',
            legacy: false,
        });
        expect(resolveAuthorLane(undefined, trees, '/private/var/lanes/agent--cleanup', resolver)).toEqual({
            path: '/var/lanes/agent--cleanup',
            branch: 'agent/cleanup',
            legacy: false,
        });
    });

    it('makes a relative lane path absolute before resolving symlinks', () => {
        const laneAbsolute = resolve('lanes/agent--relative');
        const resolver = (path: string) => (path === laneAbsolute ? `${laneAbsolute}-real` : path);
        const trees = [worktree({ path: 'lanes/agent--relative', branch: 'agent/relative' })];

        expect(resolveAuthorLane(undefined, trees, `${laneAbsolute}-real/src`, resolver)).toEqual({
            path: 'lanes/agent--relative',
            branch: 'agent/relative',
            legacy: false,
        });
    });

    it('resolves a supplied issue by branch prefix without consulting the cwd', () => {
        const trees = [...otherAuthorLanes(), worktree()];

        expect(resolveAuthorLane(12, trees, PRIMARY_ROOT)).toEqual({
            path: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
        });
        expect(resolveAuthorLane(12, trees, '/elsewhere/checkout')).toEqual({
            path: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
        });
        expect(() =>
            resolveAuthorLane(2237, [...trees, worktree({ branch: 'agent/2237/second' })], PRIMARY_ROOT)
        ).toThrow(/expected exactly one locked author lane for issue #2237/);
    });

    it('refuses a supplied issue that does not exist and touches nothing first', () => {
        const { port, calls } = fakePort({ issueExists: false, dirty: true });

        expect(() => publishLane(12, port)).toThrow(/issue #12 does not exist in jcosta33\/sourdaw/);
        expect(calls).toContain('issueExists:12');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('reads issue existence from the gh api exit status, not from stdout alone', () => {
        expect(issueLookupArgs(12)).toEqual([
            'api',
            'repos/jcosta33/sourdaw/issues/12',
            '--jq',
            '{number: .number, isPullRequest: (has("pull_request"))}',
        ]);
        const found = issueExistsFromLookup(12, {
            status: 0,
            stdout: '{"number":12,"isPullRequest":false}\n',
            stderr: '',
        });
        expect(found).toBe(true);
        expect(issueExistsFromLookup(12, { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' })).toBe(false);
        expect(() =>
            issueExistsFromLookup(12, { status: 1, stdout: '', stderr: 'gh: Bad credentials (HTTP 401)' })
        ).toThrow(/Bad credentials/);
    });

    it('looks the issue up with a token-bearing gh that starts outside the primary checkout', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-issue-lookup-')));
        try {
            const primary = join(root, 'primary');
            const record = join(root, 'record');
            const gh = join(root, 'bin', 'gh');
            mkdirSync(primary);
            mkdirSync(dirname(gh));
            fixtureGit(primary, ['init', '-q', '-b', 'main']);
            writeFileSync(
                gh,
                [
                    '#!/bin/sh',
                    `printf '%s\\n' "$(pwd -P)" "$(git rev-parse --show-toplevel 2>/dev/null)" > ${JSON.stringify(record)}`,
                    `printf '{"number":12,"isPullRequest":false}\\n'`,
                    '',
                ].join('\n')
            );
            chmodSync(gh, 0o755);
            // Composed at runtime: the pull-request secret scan matches token-shaped literals in source.
            const token = ['ghs', 'issue', 'lookup', 'sentinel'].join('_');

            const session: GhSession = {
                configDir: join(root, 'app'),
                env: { PATH: process.env.PATH, GH_TOKEN: token },
                dispose: () => {},
            };

            const found = shellPort(session, primary, primary, { git: 'git', gh }).issueExists(12);

            const [cwd, toplevel] = readFileSync(record, 'utf8').split('\n');
            expect(found).toBe(true);
            expect(cwd).not.toBe(primary);
            expect(toplevel).toBe('');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuses a pull-request number, which the issues endpoint resolves just as happily', () => {
        expect(() =>
            issueExistsFromLookup(2254, { status: 0, stdout: '{"number":2254,"isPullRequest":true}\n', stderr: '' })
        ).toThrow(/#2254 in jcosta33\/sourdaw is a pull request, not an issue/);
    });

    it('parses porcelain worktrees and argv', () => {
        const parsed = parsePublishWorktrees(
            'worktree /repo\0HEAD root\0branch refs/heads/main\0\0worktree /lane\0HEAD head\0branch refs/heads/agent/12/work\0locked active:sourdaw-author\0\0'
        );
        expect(parsed[1]).toEqual({
            path: '/lane',
            branch: 'agent/12/work',
            locked: true,
            lockReason: AUTHOR_LOCK_REASON,
        });
        expect(parsePublishLaneArgs(['12'])).toEqual({ issue: 12, help: false });
        expect(parsePublishLaneArgs(['12', '--relates'])).toEqual({ issue: 12, relationship: 'relates', help: false });
        expect(parsePublishLaneArgs(['--lane', CLEANUP_LANE, '--relates'])).toEqual({
            lanePath: CLEANUP_LANE,
            relationship: 'relates',
            help: false,
        });
        expect(parsePublishLaneArgs(['--test', TEST_INSTRUCTIONS, '12', '--relates'])).toEqual({
            issue: 12,
            relationship: 'relates',
            testInstructions: TEST_INSTRUCTIONS,
            help: false,
        });
        expect(parsePublishLaneArgs(['--summary', DEFAULT_SUMMARY, '12', '--test', TEST_INSTRUCTIONS])).toEqual({
            issue: 12,
            summary: DEFAULT_SUMMARY,
            testInstructions: TEST_INSTRUCTIONS,
            help: false,
        });
        expect(parsePublishLaneArgs(['--relates'])).toEqual({ relationship: 'relates', help: false });
        expect(parsePublishLaneArgs(['12', '--model', 'GLM-5.3', '--milestone', 'v1.2'])).toEqual({
            issue: 12,
            model: 'glm-5.3',
            milestone: 'v1.2',
            help: false,
        });
        expect(parsePublishLaneArgs(['12', '--project', 'Roadmap'])).toEqual({
            issue: 12,
            projects: ['Roadmap'],
            help: false,
        });
        expect(
            parsePublishLaneArgs([
                '12',
                '--model',
                'GLM-5.3',
                '--milestone',
                'v1.2',
                '--project',
                'Roadmap',
                '--project',
                'Backlog',
            ])
        ).toEqual({
            issue: 12,
            model: 'glm-5.3',
            milestone: 'v1.2',
            projects: ['Roadmap', 'Backlog'],
            help: false,
        });
        expect(parsePublishLaneArgs(['--project', 'Roadmap', '--project', 'Roadmap'])).toEqual({
            projects: ['Roadmap'],
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--project'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--project', '--label'])).toThrow(/usage/);
        expect(parsePublishLaneArgs(['12', '--label', 'bug', '--label', 'ENHANCEMENT', '--label', 'bug'])).toEqual({
            issue: 12,
            labels: ['bug', 'ENHANCEMENT'],
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--label'])).toThrow(/usage/);
        expect(parsePublishLaneArgs([])).toEqual({ help: false });
        expect(parsePublishLaneArgs(['--help'])).toEqual({ help: true });
        expect(() => parsePublishLaneArgs(['12', '13'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--relates', '--relates'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--test'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--test', TEST_INSTRUCTIONS, '--test', TEST_INSTRUCTIONS])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--summary'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--summary', DEFAULT_SUMMARY, '--summary', DEFAULT_SUMMARY])).toThrow(
            /usage/
        );
        expect(() => parsePublishLaneArgs(['--lane', 'relative/lane'])).toThrow(/absolute path/);
        expect(() => parsePublishLaneArgs(['12', '--lane', CLEANUP_LANE])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['beat'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--model', 'glm 5.3'])).toThrow(
            /--model must be the lowercase public name of the model itself/
        );
        expect(() => parsePublishLaneArgs(['12', '--model', 'builtin:glm-5.3'])).toThrow(
            /dropping only deployment-routing prefixes and date-snapshot suffixes/
        );
        expect(() => parsePublishLaneArgs(['12', '--model', 'glm_5.3'])).toThrow(
            /--model must be the lowercase public name of the model itself/
        );
        expect(parsePublishLaneArgs(['12', '--model', 'GLM-5.3-Flash'])).toEqual({
            issue: 12,
            model: 'glm-5.3-flash',
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--model'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--model', 'glm-5.3', '--model', 'kimi-k2.5'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--milestone', 'v1.2', '--milestone', 'v1.3'])).toThrow(/usage/);
    });

    it('prints the --test guidance under the usage line on --help', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        let lines: string[] = [];
        try {
            await expect(runPublishLaneCli(['--help'])).resolves.toBe(0);
            lines = log.mock.calls.map((call) => call.map((part) => String(part)).join(' '));
        } finally {
            log.mockRestore();
        }

        expect(lines[0]).toBe(PUBLISH_LANE_USAGE.replace('usage:', 'Usage:'));
        expect(lines).toContain(PUBLISH_LANE_TEST_GUIDANCE);
        // The guidance derives its tree list from PRODUCT_SCOPE_PREFIXES, so this containment is
        // content-level: dropping a tree from the interpolation reddens here without restating
        // the literals beside the constant.
        const guidance = lines.find((line) => line.includes('product-scope')) ?? '';
        for (const prefix of PRODUCT_SCOPE_PREFIXES_UNDER_TEST) {
            expect(guidance).toContain(prefix);
        }
    });

    it('carries the selected lane path into the port for explicit path resolution', () => {
        const session: GhSession = { configDir: '/tmp/sourdaw-gh', env: {}, dispose: () => undefined };
        const here = import.meta.dirname;

        expect(here).not.toBe(resolvePrimaryRoot(undefined, here));
        expect(shellPort(session, here).cwd()).toBe(here);
        expect(shellPort(session).cwd()).toBe(process.cwd());
    });
});
