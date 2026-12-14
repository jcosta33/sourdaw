import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { AUTHOR_BOT_COMMIT_EMAIL, AUTHOR_BOT_COMMIT_NAME, AUTHOR_LOCK_REASON } from '../githubAppIdentity.ts';
import { shellPort, stampLaneIdentities, summarizeLaneIdentityRun } from '../stampLaneIdentity.ts';

/**
 * `lane:identity` is the backfill route `lane:publish`'s authorship refusal names, so the fixture
 * is a real primary checkout with real worktrees: the claim under test is which worktrees' scoped
 * git config changes, and that is only honest when real git writes and reads it.
 */
const scratchRoots: string[] = [];
afterAll(() => {
    for (const root of scratchRoots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function fixtureGit(repository: string, args: string[]): string {
    return execFileSync('git', args, {
        cwd: repository,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
}

function primaryFixture(): {
    root: string;
    authorLane: string;
    typedIssueLane: string;
    typedIssuelessLane: string;
    scratchLane: string;
    foreignLockLane: string;
    strayLockLane: string;
    unknownTypeLane: string;
} {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-lane-identity-')));
    scratchRoots.push(root);
    fixtureGit(root, ['init', '-b', 'main']);
    fixtureGit(root, ['config', 'user.name', 'Fixture']);
    fixtureGit(root, ['config', 'user.email', 'fixture@example.com']);
    writeFileSync(join(root, '.gitignore'), '.agents/\n');
    fixtureGit(root, ['add', '.gitignore']);
    fixtureGit(root, ['commit', '--no-gpg-sign', '-m', 'chore: base']);
    const authorLane = join(root, '.agents', 'worktrees', 'agent-12-work');
    fixtureGit(root, ['worktree', 'add', '-b', 'agent/12/work', authorLane]);
    fixtureGit(root, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, authorLane]);
    const scratchLane = join(root, '.agents', 'worktrees', 'scratch');
    fixtureGit(root, ['worktree', 'add', '-b', 'scratch-branch', scratchLane]);
    // The negatives pin the two `authorLanes` predicates a porcelain worktree record can falsify —
    // the lock reason and the `agent/` branch prefix — so deleting either turns the spec red: this
    // one is branch-shaped but locked for a different purpose. The remaining `locked` predicate is
    // logically implied by the lock-reason check on porcelain records (`lockReason` is derived only
    // from the `locked` field), so no worktree-list fixture can falsify it; its deletion alone
    // would stay green and is guarded by this comment instead.
    const foreignLockLane = join(root, '.agents', 'worktrees', 'agent-13-foreign-lock');
    fixtureGit(root, ['worktree', 'add', '-b', 'agent/13/foreign-lock', foreignLockLane]);
    fixtureGit(root, ['worktree', 'lock', '--reason', 'lane-remove:12345', foreignLockLane]);
    // And this one carries the exact author lock but on a non-agent branch.
    const strayLockLane = join(root, '.agents', 'worktrees', 'stray-author-lock');
    fixtureGit(root, ['worktree', 'add', '-b', 'collab/session', strayLockLane]);
    fixtureGit(root, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, strayLockLane]);
    // Typed lanes are author lanes exactly as `agent/` lanes are: the branch type is the prefix.
    const typedIssueLane = join(root, '.agents', 'worktrees', 'fix-14-typed');
    fixtureGit(root, ['worktree', 'add', '-b', 'fix/14/typed', typedIssueLane]);
    fixtureGit(root, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, typedIssueLane]);
    const typedIssuelessLane = join(root, '.agents', 'worktrees', 'docs--typed');
    fixtureGit(root, ['worktree', 'add', '-b', 'docs/typed', typedIssuelessLane]);
    fixtureGit(root, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, typedIssuelessLane]);
    // `style` is not a lane type, so a locked worktree on it is no author lane.
    const unknownTypeLane = join(root, '.agents', 'worktrees', 'style--typed');
    fixtureGit(root, ['worktree', 'add', '-b', 'style/typed', unknownTypeLane]);
    fixtureGit(root, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, unknownTypeLane]);
    return {
        root,
        authorLane,
        typedIssueLane,
        typedIssuelessLane,
        scratchLane,
        foreignLockLane,
        strayLockLane,
        unknownTypeLane,
    };
}

/** The per-worktree config file a `--worktree` write lands in; its existence is the scoped state. */
function worktreeConfigFile(root: string, worktreeName: string): string {
    return join(root, '.git', 'worktrees', worktreeName, 'config.worktree');
}

describe('lane identity stamping', () => {
    it('stamps exactly the locked author lanes and leaves every other worktree unstamped', () => {
        const f = primaryFixture();

        const { stamps, missing } = stampLaneIdentities(shellPort(f.root));

        const changedKeys = ['user.name', 'user.email', 'commit.gpgsign'];
        expect([...stamps].sort((a, b) => a.lane.localeCompare(b.lane))).toEqual(
            [
                { lane: f.authorLane, changedKeys },
                { lane: f.typedIssueLane, changedKeys },
                { lane: f.typedIssuelessLane, changedKeys },
            ].sort((a, b) => a.lane.localeCompare(b.lane))
        );
        expect(existsSync(worktreeConfigFile(f.root, 'fix-14-typed'))).toBe(true);
        expect(existsSync(worktreeConfigFile(f.root, 'docs--typed'))).toBe(true);
        expect(existsSync(worktreeConfigFile(f.root, 'style--typed'))).toBe(false);
        expect(fixtureGit(f.authorLane, ['config', 'user.name'])).toBe(AUTHOR_BOT_COMMIT_NAME);
        expect(fixtureGit(f.authorLane, ['config', 'user.email'])).toBe(AUTHOR_BOT_COMMIT_EMAIL);
        expect(fixtureGit(f.authorLane, ['config', 'commit.gpgsign'])).toBe('false');
        expect(existsSync(worktreeConfigFile(f.root, 'agent-12-work'))).toBe(true);
        expect(existsSync(worktreeConfigFile(f.root, 'scratch'))).toBe(false);
        expect(existsSync(worktreeConfigFile(f.root, 'agent-13-foreign-lock'))).toBe(false);
        expect(existsSync(worktreeConfigFile(f.root, 'stray-author-lock'))).toBe(false);
        expect(missing).toEqual([]);
    });

    it('reports a stamped lane as already carrying the identity on a second run', () => {
        const f = primaryFixture();
        stampLaneIdentities(shellPort(f.root));

        const second = stampLaneIdentities(shellPort(f.root)).stamps;

        expect([...second].sort((a, b) => a.lane.localeCompare(b.lane))).toEqual(
            [f.authorLane, f.typedIssueLane, f.typedIssuelessLane]
                .map((lane) => ({ lane, changedKeys: [] }))
                .sort((a, b) => a.lane.localeCompare(b.lane))
        );
        expect(fixtureGit(f.authorLane, ['config', 'user.email'])).toBe(AUTHOR_BOT_COMMIT_EMAIL);
    });

    it('reports a locked author lane whose directory vanished and still stamps every other lane', () => {
        const f = primaryFixture();
        // Git never marks a locked worktree prunable, so the record still reads as an author lane.
        rmSync(f.typedIssuelessLane, { recursive: true, force: true });
        const logs: string[] = [];
        const port = { ...shellPort(f.root), log: (message: string) => logs.push(message) };

        const run = stampLaneIdentities(port);

        const changedKeys = ['user.name', 'user.email', 'commit.gpgsign'];
        expect(run.missing).toEqual([f.typedIssuelessLane]);
        expect([...run.stamps].sort((a, b) => a.lane.localeCompare(b.lane))).toEqual(
            [
                { lane: f.authorLane, changedKeys },
                { lane: f.typedIssueLane, changedKeys },
            ].sort((a, b) => a.lane.localeCompare(b.lane))
        );
        expect(fixtureGit(f.typedIssueLane, ['config', 'user.email'])).toBe(AUTHOR_BOT_COMMIT_EMAIL);
        expect(logs).toContain(`${f.typedIssuelessLane} is missing on disk; skipped`);
    });

    it('reports a locked author lane whose directory lost its git link instead of stamping the primary', () => {
        const f = primaryFixture();
        // Without its `.git` file the directory is no worktree, so git would walk up to the primary.
        rmSync(join(f.typedIssuelessLane, '.git'));
        const logs: string[] = [];
        const port = { ...shellPort(f.root), log: (message: string) => logs.push(message) };

        const run = stampLaneIdentities(port);

        expect(run.missing).toEqual([f.typedIssuelessLane]);
        expect(run.stamps.map((stamp) => stamp.lane).sort()).toEqual([f.authorLane, f.typedIssueLane].sort());
        expect(logs).toContain(`${f.typedIssuelessLane} is missing on disk; skipped`);
        expect(existsSync(join(f.root, '.git', 'config.worktree'))).toBe(false);
        expect(summarizeLaneIdentityRun(run, () => undefined)).toBe(1);
    });

    it('writes the shared extension once and leaves it unwritten once the repository enables it', () => {
        const f = primaryFixture();
        const writes: string[][] = [];
        const recordingPort = () => {
            const port = shellPort(f.root);
            return {
                ...port,
                run: (command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => {
                    writes.push(args);
                    port.run(command, args, cwd, env);
                },
            };
        };
        const extensionWrite = ['config', 'extensions.worktreeConfig', 'true'];

        stampLaneIdentities(recordingPort());
        const firstRunExtensionWrites = writes.filter((args) => args.join(' ') === extensionWrite.join(' '));
        writes.length = 0;
        stampLaneIdentities(recordingPort());

        expect(firstRunExtensionWrites).toHaveLength(1);
        expect(writes).not.toContainEqual(extensionWrite);
        expect(fixtureGit(f.root, ['config', '--local', '--get', 'extensions.worktreeConfig'])).toBe('true');
    });

    it('retries the shared extension write while another writer holds the config lock', () => {
        const f = primaryFixture();
        const lock = join(f.root, '.git', 'config.lock');
        const port = shellPort(f.root);
        let attempts = 0;

        const run = stampLaneIdentities({
            ...port,
            log: () => undefined,
            run: (command, args, cwd, env) => {
                if (args[1] === 'extensions.worktreeConfig') {
                    attempts += 1;
                    if (attempts === 1) {
                        writeFileSync(lock, '');
                    } else {
                        rmSync(lock);
                    }
                }
                port.run(command, args, cwd, env);
            },
        });

        expect(attempts).toBe(2);
        expect(run.missing).toEqual([]);
        expect(fixtureGit(f.authorLane, ['config', 'user.name'])).toBe(AUTHOR_BOT_COMMIT_NAME);
    });

    it('writes the shared extension in the C locale, whose lock error words the retry recognises', () => {
        const f = primaryFixture();
        const port = shellPort(f.root);
        const locales: Array<string | undefined> = [];

        stampLaneIdentities({
            ...port,
            log: () => undefined,
            run: (command, args, cwd, env) => {
                if (args[1] === 'extensions.worktreeConfig') {
                    locales.push(env?.LC_ALL);
                }
                port.run(command, args, cwd, env);
            },
        });

        expect(locales).toEqual(['C']);
    });
});

describe('lane identity summary', () => {
    it('exits zero when every author lane was checked', () => {
        const logs: string[] = [];
        const code = summarizeLaneIdentityRun(
            {
                stamps: [
                    { lane: '/a', changedKeys: ['user.name'] },
                    { lane: '/b', changedKeys: [] },
                ],
                missing: [],
            },
            (message) => logs.push(message)
        );

        expect(code).toBe(0);
        expect(logs).toEqual(['2 author lanes checked, 1 restamped']);
    });

    it('exits nonzero naming the count when an author lane was missing on disk', () => {
        const logs: string[] = [];
        const code = summarizeLaneIdentityRun(
            { stamps: [{ lane: '/a', changedKeys: [] }], missing: ['/gone'] },
            (message) => logs.push(message)
        );

        expect(code).toBe(1);
        expect(logs).toEqual(['1 author lane checked, 0 restamped, 1 missing on disk']);
    });
});
