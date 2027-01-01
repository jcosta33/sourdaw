import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AUTHOR_BOT_NODE_ID, AUTHOR_LOCK_REASON, githubAuthorizationGitEnv } from '../githubAppIdentity.ts';
import { administrationDirectory, isCanonicalReviewLanePath } from '../laneOperationProbe.ts';
import { guardFailureReceiptPath, supersessionCommentBody, type GuardFailureReceipt } from '../prContract.ts';
import { prunableEntries } from '../pruneLane.ts';
import {
    capture,
    disposableIgnored,
    inside,
    isExpectedReviewLaneName,
    isExpectedReviewLanePath,
    isValidLaneIdentity,
    laneIdentity,
    LaneSafetyRefusal,
    parseReviewLanePrNumber,
    parseStrandArgs,
    parseWorktrees,
    removeLane,
    resolveLaneTarget,
    sameLaneIdentity,
    shellPort,
    strandLane,
    STRAND_RECEIPTS_DIR,
    type IssueComment,
    type LaneRemovalPort,
    type LaneStrandPort,
    type PullRequest,
    type PullRequestStateEvent,
    type ReplacementPullRequest,
    type ShellRunner,
    type Worktree,
} from '../removeLane';
import { clearGuardFailureReceipt, writeGuardFailureReceipt } from '../resourceGuard.ts';

import { relativeImportClosure } from './fixtures/relativeImportClosure.ts';

// A global `trace2.eventtarget` can feed a background daemon (git-ai) that writes `.git/ai` into a
// repository after each git command returns, racing the fixtures' deletion with ENOTEMPTY. Global
// config can also invoke signing helpers, LFS filters, hooks, or detached maintenance daemons.
delete process.env.GIT_CONFIG_PARAMETERS;
process.env.GIT_TRACE2_EVENT = '0';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
process.env.GIT_CONFIG_COUNT = '2';
process.env.GIT_CONFIG_KEY_0 = 'maintenance.auto';
process.env.GIT_CONFIG_VALUE_0 = 'false';
process.env.GIT_CONFIG_KEY_1 = 'gc.auto';
process.env.GIT_CONFIG_VALUE_1 = '0';

const FIXTURE_GIT_CHILD_TIMEOUT_MS = 2_000;
const FIXTURE_CLEANUP_HEADROOM_MS = 2_000;

function fixtureGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TRACE2_EVENT: '0',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'maintenance.auto',
        GIT_CONFIG_VALUE_0: 'false',
        GIT_CONFIG_KEY_1: 'gc.auto',
        GIT_CONFIG_VALUE_1: '0',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.com',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.com',
    };
    delete env.GIT_CONFIG_PARAMETERS;
    return overrides === undefined ? env : { ...env, ...overrides };
}

function realGitCaseTimeout(maxGitCalls: number, childTimeoutMs = FIXTURE_GIT_CHILD_TIMEOUT_MS): number {
    return maxGitCalls * childTimeoutMs + FIXTURE_CLEANUP_HEADROOM_MS;
}

type FixtureGitOptions = {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    preserveStdout?: boolean;
    timeoutMs?: number;
};

function runFixtureGit(args: string[], options: FixtureGitOptions): string {
    const result = spawnSync('git', args, {
        cwd: options.cwd,
        env: options.env ?? fixtureGitEnv(),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: options.timeoutMs ?? FIXTURE_GIT_CHILD_TIMEOUT_MS,
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(
            result.stderr.trim() || `git ${args.join(' ')} failed with exit ${String(result.status ?? result.signal)}`
        );
    }
    return options.preserveStdout === true ? result.stdout : result.stdout.trim();
}

function fixtureGitShell(cwd: string, env?: NodeJS.ProcessEnv): ShellRunner {
    return {
        capture: (command, args, options) => {
            if (command !== 'git') {
                throw new Error(`unexpected command ${command}`);
            }
            return runFixtureGit(args, { cwd, env, preserveStdout: options?.preserveStdout });
        },
        run: (command, args) => {
            if (command !== 'git') {
                throw new Error(`unexpected command ${command}`);
            }
            runFixtureGit(args, { cwd, env });
        },
    };
}

const root = '/repo';
const target = '/repo/.agents/worktrees/feature';
const reviewTarget = '/repo/.agents/worktrees/review-1976';

function worktree(overrides: Partial<Worktree> = {}): Worktree {
    return {
        path: target,
        head: 'head',
        branch: 'feat/work',
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
        ...overrides,
    };
}

function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
    return {
        number: 42,
        state: 'MERGED',
        isDraft: false,
        headRefName: 'feat/work',
        headRefOid: 'head',
        headRepository: 'jcosta33/sourdaw',
        baseRefName: 'main',
        mergedAt: '2026-08-12T00:00:00Z',
        ...overrides,
    };
}

function stateEvent(
    event: 'closed' | 'reopened',
    overrides: Partial<PullRequestStateEvent> = {}
): PullRequestStateEvent {
    return {
        event,
        createdAt: '2026-08-15T00:00:00Z',
        actorNodeId: AUTHOR_BOT_NODE_ID,
        actorLogin: 'renamed-author[bot]',
        actorType: 'Bot',
        ...overrides,
    };
}

function supersessionReceipt(replacement = 99, overrides: Partial<IssueComment> = {}, head?: string): IssueComment {
    return {
        body: supersessionCommentBody(replacement, head),
        authorNodeId: AUTHOR_BOT_NODE_ID,
        authorLogin: 'renamed-author[bot]',
        authorType: 'Bot',
        createdAt: '2026-08-15T00:00:00Z',
        ...overrides,
    };
}

function supersededPullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
    return pullRequest({ state: 'CLOSED', mergedAt: null, ...overrides });
}

type FakeInput = {
    root?: string;
    lane?: Worktree;
    currentDirectory?: string;
    active?: boolean;
    alive?: boolean;
    dirty?: boolean;
    ignored?: string[];
    operation?: string;
    remoteHead?: string | null;
    pullRequests?: PullRequest[];
    commitPullRequests?: PullRequest[];
    comments?: IssueComment[];
    stateEvents?: PullRequestStateEvent[];
    replacement?: Partial<ReplacementPullRequest>;
};

function fakePort(input: FakeInput = {}) {
    const calls: string[] = [];
    let locked = input.lane?.locked ?? false;
    const lane = input.lane ?? worktree();
    const port: LaneRemovalPort = {
        fetch: () => calls.push('fetch'),
        repository: () => 'jcosta33/sourdaw',
        currentDirectory: () => input.currentDirectory ?? input.root ?? root,
        worktrees: () => [worktree({ path: input.root ?? root, branch: 'main' }), { ...lane, locked }],
        active: () => input.active ?? false,
        processAlive: () => input.alive ?? true,
        dirty: () => input.dirty ?? false,
        ignored: () => input.ignored ?? [],
        operation: () => input.operation,
        remoteHead: () => (input.remoteHead === null ? undefined : (input.remoteHead ?? 'head')),
        pullRequests: () => input.pullRequests ?? [pullRequest()],
        commitPullRequests: () => input.commitPullRequests ?? input.pullRequests ?? [pullRequest()],
        comments: (number) => {
            calls.push(`comments:${number}`);
            return input.comments ?? [];
        },
        stateEvents: (number) => {
            calls.push(`stateEvents:${number}`);
            return input.stateEvents ?? [stateEvent('closed')];
        },
        replacement: (number) => {
            calls.push(`replacement:${number}`);
            return {
                number,
                state: 'MERGED',
                baseRefName: 'main',
                mergedAt: '2026-08-20T00:00:00Z',
                ...input.replacement,
            };
        },
        lock: (path) => {
            calls.push(`lock:${path}`);
            locked = true;
        },
        unlock: (path) => {
            calls.push(`unlock:${path}`);
            locked = false;
        },
        remove: (path) => calls.push(`remove:${path}`),
        clearGuardFailure: (laneName) => {
            calls.push(`clearGuardFailure:${laneName}`);
            clearGuardFailureReceipt(input.root ?? root, laneName);
        },
    };
    return { port, calls };
}

function fakeStrandPort(input: FakeInput = {}) {
    const base = fakePort(input);
    const receipts: Array<{ laneName: string; body: string }> = [];
    // The receipt files as the strand flow sees them: written by `writeReceipt`, read back by
    // `readReceipt`, exactly like the primary root's `.agents/lane-strands/` directory.
    const receiptFiles = new Map<string, string>();
    const refs = new Map<string, string>();
    const port: LaneStrandPort = {
        ...base.port,
        readRef: (ref) => refs.get(ref),
        createRef: (ref, head) => {
            if (refs.has(ref)) {
                throw new Error(`cannot lock ref '${ref}': reference already exists`);
            }
            refs.set(ref, head);
            base.calls.push(`ref:${ref}:${head}`);
        },
        readReceipt: (laneName) => receiptFiles.get(laneName),
        writeReceipt: (laneName, body) => {
            receipts.push({ laneName, body });
            receiptFiles.set(laneName, body);
            base.calls.push(`receipt:${laneName}`);
        },
        deleteBranch: (branch) => {
            base.calls.push(`branch:-D:${branch}`);
        },
        log: (message) => {
            base.calls.push(`log:${message}`);
        },
    };
    return { port, calls: base.calls, receipts, receiptFiles, refs };
}

function withTempDirectory(prefix: string, fn: (directory: string) => void) {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    try {
        fn(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
}

function withGitFixture(fn: (context: { repository: string; git: (args: string[], cwd?: string) => string }) => void) {
    withTempDirectory('sourdaw-lane-fixture-', (repository) => {
        const git = (args: string[], cwd = repository) => runFixtureGit(args, { cwd });
        git(['init', '-b', 'main']);
        writeFileSync(join(repository, 'tracked.txt'), 'fixture\n');
        git(['add', '.']);
        git(['commit', '-m', 'fixture']);
        fn({ repository, git });
    });
}

const repositoryRoot = join(import.meta.dirname, '..', '..');
const removalCli = join(repositoryRoot, 'scripts', 'removeLane.ts');

/**
 * A temporary repository whose `origin/main` pins a byte copy of the removal CLI's relative-import
 * closure. The real CLI runs from the working tree while Git resolves `origin/main` in this fixture;
 * its origin names a missing local repository, so a run that passes verification refuses at fetch
 * before it can lock or remove a lane.
 */
function removalClosureFixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-remove-closure-')));
    const git = (args: string[]) => runFixtureGit(args, { cwd: root });
    try {
        git(['init', '-b', 'main']);
        git(['config', 'user.name', 'Fixture']);
        git(['config', 'user.email', 'fixture@example.com']);
        git(['remote', 'add', 'origin', join(root, 'missing-origin.git')]);
        const closure = relativeImportClosure(repositoryRoot, 'scripts/removeLane.ts');
        for (const path of closure) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), readFileSync(join(repositoryRoot, path)));
        }
        git(['add', 'scripts']);
        git(['commit', '-m', 'test: pin lane removal sources']);
        git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
        const run = (args: string[]) =>
            spawnSync(process.execPath, [removalCli, ...args], {
                cwd: root,
                encoding: 'utf8',
                env: fixtureGitEnv(),
                timeout: FIXTURE_GIT_CHILD_TIMEOUT_MS * 8,
            });
        return {
            closure,
            git,
            root,
            run,
            dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),
        };
    } catch (error) {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        throw error;
    }
}

function directRemovalModes(target: string) {
    return [
        { name: 'lane:remove', args: [target] },
        { name: 'lane:strand', args: ['--strand', target, '--reason', 'verify the import closure'] },
    ];
}

describe('direct lane-removal import-closure verification', () => {
    const owner = 'scripts/lane-removal/ownership.ts';

    it.each(['missing', 'mutated'] as const)(
        'refuses a %s non-root closure owner in both direct entry modes',
        { timeout: 60_000 },
        (kind) => {
            const f = removalClosureFixture();
            try {
                expect(f.closure).toEqual(
                    expect.arrayContaining([
                        'scripts/removeLane.ts',
                        owner,
                        'scripts/trusted-github/import-scan.ts',
                        'scripts/trusted-github/source-lexer.ts',
                    ])
                );
                if (kind === 'missing') {
                    f.git(['rm', owner]);
                } else {
                    const path = join(f.root, owner);
                    writeFileSync(path, `${readFileSync(path, 'utf8')}\n// mutated\n`);
                    f.git(['add', owner]);
                }
                f.git(['commit', '-m', `test: make the owner ${kind}`]);
                f.git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

                const refusal =
                    kind === 'missing'
                        ? `${owner} has no blob on origin/main; refusing to run an unverifiable copy`
                        : `${owner} does not match origin/main; refusing to run a mutated copy`;
                const target = join(f.root, '.agents', 'worktrees', 'closure-check');
                for (const { args } of directRemovalModes(target)) {
                    const result = f.run(args);
                    expect(result.error).toBeUndefined();
                    expect(result.status).toBe(1);
                    expect(result.stderr).toContain(refusal);
                }
            } finally {
                f.dispose();
            }
        }
    );

    it('accepts a pristine closure in both direct entry modes', { timeout: 60_000 }, () => {
        const f = removalClosureFixture();
        try {
            expect(f.closure).toEqual(
                expect.arrayContaining([
                    'scripts/removeLane.ts',
                    owner,
                    'scripts/trusted-github/import-scan.ts',
                    'scripts/trusted-github/source-lexer.ts',
                ])
            );
            const target = join(f.root, '.agents', 'worktrees', 'closure-check');
            for (const { args } of directRemovalModes(target)) {
                const result = f.run(args);
                expect(result.error).toBeUndefined();
                expect(result.status).toBe(1);
                expect(result.stderr).not.toContain('origin/main; refusing');
                expect(result.stderr).toContain('missing-origin.git');
            }
        } finally {
            f.dispose();
        }
    });
});

function withUnusualIgnoredLane(fn: (input: { repository: string; lane: string; ignored: string[] }) => void) {
    withTempDirectory('sourdaw-lane-fixture-', (repository) => {
        const lane = join(repository, '.agents/worktrees/feature');
        const protectedDirectory = join(lane, '.agents', 'records\n', 'dist');
        mkdirSync(protectedDirectory, { recursive: true });
        mkdirSync(join(lane, 'node_modules'), { recursive: true });
        runFixtureGit(['init', '-b', 'main'], { cwd: lane });
        writeFileSync(join(lane, '.gitignore'), 'receipt.json\nnode_modules/\n');
        writeFileSync(join(protectedDirectory, 'receipt.json'), 'must survive\n');
        writeFileSync(join(protectedDirectory, 'keep.txt'), 'unignored sibling\n');
        writeFileSync(join(lane, 'node_modules', 'output.js'), 'disposable\n');
        fn({ repository, lane, ignored: shellPort().ignored(lane) });
    });
}

function withLeadingLineFeedIgnoredLane(fn: (input: { repository: string; lane: string; ignored: string[] }) => void) {
    withTempDirectory('sourdaw-lane-fixture-', (repository) => {
        const lane = join(repository, '.agents/worktrees/feature');
        const protectedDirectory = join(lane, '\ndist');
        mkdirSync(protectedDirectory, { recursive: true });
        mkdirSync(join(lane, 'node_modules'), { recursive: true });
        runFixtureGit(['init', '-b', 'main'], { cwd: lane });
        writeFileSync(join(lane, '.gitignore'), 'receipt.json\nnode_modules/\n');
        writeFileSync(join(protectedDirectory, 'keep.txt'), 'tracked sibling\n');
        writeFileSync(join(protectedDirectory, 'receipt.json'), 'must survive\n');
        writeFileSync(join(lane, 'node_modules', 'output.js'), 'disposable\n');
        runFixtureGit(['add', '.gitignore', '\ndist/keep.txt'], { cwd: lane });
        runFixtureGit(['commit', '-m', 'fixture'], { cwd: lane });
        fn({ repository, lane, ignored: shellPort().ignored(lane) });
    });
}

function withBackslashIgnoredLane(fn: (input: { repository: string; lane: string; ignored: string[] }) => void) {
    withTempDirectory('sourdaw-lane-fixture-', (repository) => {
        const lane = join(repository, '.agents/worktrees/feature');
        mkdirSync(lane, { recursive: true });
        runFixtureGit(['init', '-b', 'main'], { cwd: lane });
        writeFileSync(join(lane, '.gitignore'), '*.json\nnode_modules/\n');
        writeFileSync(join(lane, 'node_modules\\receipt.json'), 'user data\n');
        mkdirSync(join(lane, 'node_modules'), { recursive: true });
        writeFileSync(join(lane, 'node_modules', 'generated.js'), 'disposable\n');
        fn({ repository, lane, ignored: shellPort().ignored(lane) });
    });
}

describe('disposableIgnored', () => {
    it.each([
        ['node_modules/', true],
        ['.DS_Store', true],
        ['electron/out/', true],
        ['electron/out/main.js', true],
        ['release/desktop/', true],
        ['release/desktop/mac-arm64/Sourdaw.app', true],
        ['crates/sourdaw-native/sourdaw-native.node', true],
        ['crates/sourdaw-native/sourdaw-plugin-scan-helper', true],
        ['crates/sourdaw-native/sourdaw-plugin-scan-helper.exe', true],
        ['.agents/guard-storage-fixtures', true],
        ['.agents/guard-storage-fixtures/', true],
        ['.agents/guard-storage-fixtures/storage-abc/holder.pid', true],
        ['.agents/ui-scripts/shot.png', true],
        ['.agents/guard-storage', false],
        ['.agents/guard-storage/', false],
        ['.agents/guard-storage/owners/holder.json', false],
        ['.agents/guard-storage-fixtures-other', false],
        ['.agents/worktrees/x', false],
        ['.agents/review-bundles/x', false],
        ['.agents/review-bundles/5503-0c33d1a0/dist/x', false],
        ['.agents/guard-storage/target/owner.json', false],
        ['.agents/lane-strands/x/coverage/y', false],
        ['.agents/lane-strands/x/target', false],
        ['packages/app/dist/x', true],
        ['node_modules/y', true],
        ['release/', false],
        ['release', false],
        ['release/open-source-inventory.json', false],
        ['release/desktop-runtime-material.json', false],
        ['crates/sourdaw-native/src/lib.rs', false],
        ['crates/sourdaw-native/src/bin/sourdaw-plugin-scan-helper.rs', false],
        ['crates/sourdaw-native/nested/x.node', false],
        ['crates/sourdaw-native/nested/sourdaw-plugin-scan-helper', false],
        ['crates/other/x.node', false],
        ['packages/electron/out/x', false],
        ['.env', false],
        ['node_modules\\receipt.json', false],
        ['package\\node_modules\\receipt.json', false],
        ['node_modules/file\\receipt.json', true],
        ['x/dist/.env', false],
        ['dist/.env.local', false],
        ['node_modules/foo/.npmrc', false],
        ['target/id_rsa', false],
        ['target/id_ed25519.pub', false],
        ['coverage/server.pem', false],
        ['test-results/signing.key', false],
        ['dist/bundle.p12', false],
        ['playwright-report/cert.pfx', false],
        ['target/release.keystore', false],
        ['target/upload.jks', false],
        ['dist/.netrc', false],
        ['dist/.pgpass', false],
        ['dist/credentials.json', false],
        ['dist/.env/', false],
        ['electron/out/.env', false],
        ['release/desktop/credentials', false],
        ['.agents/guard-storage-fixtures/id_ecdsa', false],
        ['x/dist/bundle.js', true],
        ['node_modules/foo/index.js', true],
        ['target/debug/keys.rlib', true],
        ['dist/environment.js', true],
    ])('treats %s as disposable: %s', (path, expected) => {
        expect(disposableIgnored(path)).toBe(expected);
    });
});

/** This repository's own ignore rules: `dist/` is wholly ignored, so git collapses it to one entry. */
function withCredentialInIgnoredDirectory(
    fn: (input: { repository: string; lane: string; ignored: string[] }) => void
) {
    withTempDirectory('sourdaw-lane-fixture-', (repository) => {
        const lane = join(repository, '.agents/worktrees/feature');
        mkdirSync(join(lane, 'dist'), { recursive: true });
        mkdirSync(join(lane, 'node_modules/pkg'), { recursive: true });
        runFixtureGit(['init', '-b', 'main'], { cwd: lane });
        writeFileSync(join(lane, '.gitignore'), 'dist/\n.env\n.env.*\nnode_modules\n');
        writeFileSync(join(lane, 'dist/.env'), 'SECRET=keep\n');
        writeFileSync(join(lane, 'dist/bundle.js'), 'generated\n');
        writeFileSync(join(lane, 'node_modules/pkg/test.pem'), 'package fixture\n');
        fn({ repository, lane, ignored: shellPort().ignored(lane) });
    });
}

describe('ignored path framing', () => {
    it(
        'lists a credential inside a wholly ignored build directory, but not inside node_modules',
        { timeout: realGitCaseTimeout(4) },
        () => {
            withCredentialInIgnoredDirectory(({ ignored }) => {
                expect([...ignored].sort()).toEqual(['dist/', 'dist/.env', 'node_modules/']);
                expect(prunableEntries(ignored)).toEqual(['node_modules/']);
            });
        }
    );

    it.each([
        ['under a credential-named directory', 'dist/credentials/token.txt'],
        ['with an upper-case credential name', 'dist/.ENV'],
    ])(
        'lists a credential %s inside a wholly ignored build directory',
        { timeout: realGitCaseTimeout(4) },
        (_case, credential) => {
            withTempDirectory('sourdaw-lane-fixture-', (repository) => {
                const lane = join(repository, '.agents/worktrees/feature');
                mkdirSync(join(lane, 'dist/credentials'), { recursive: true });
                runFixtureGit(['init', '-b', 'main'], { cwd: lane });
                writeFileSync(join(lane, '.gitignore'), 'dist/\n');
                writeFileSync(join(lane, credential), 'SECRET=keep\n');
                writeFileSync(join(lane, 'dist/bundle.js'), 'generated\n');

                const ignored = shellPort().ignored(lane);

                expect([...ignored].sort()).toEqual(['dist/', credential]);
                expect(prunableEntries(ignored)).toEqual([]);
            });
        }
    );

    it(
        'refuses removal and stranding of a lane whose wholly ignored dist/ holds a credential',
        { timeout: realGitCaseTimeout(4) },
        () => {
            withCredentialInIgnoredDirectory(({ repository, lane, ignored }) => {
                const removal = fakePort({ root: repository, lane: worktree({ path: lane }), ignored });
                expect(() => removeLane(lane, removal.port)).toThrow(/^worktree contains ignored data: dist\/\.env$/);
                expect(removal.calls).not.toContain(`remove:${lane}`);

                const strand = fakeStrandPort({ root: repository, lane: worktree({ path: lane }), ignored });
                expect(() => strandLane(lane, 'attempt', strand.port)).toThrow(
                    /^worktree contains ignored data: dist\/\.env$/
                );
                expect(strand.receipts).toEqual([]);
                expect(existsSync(join(lane, 'dist/.env'))).toBe(true);
            });
        }
    );

    it(
        'refuses removal for a raw ignored leaf whose backslash looks like a separator',
        { timeout: realGitCaseTimeout(4) },
        () => {
            withBackslashIgnoredLane(({ repository, lane, ignored }) => {
                expect(ignored).toContain('node_modules\\receipt.json');
                expect(ignored).toContain('node_modules/');

                const removal = fakePort({
                    root: repository,
                    lane: worktree({ path: lane, locked: true, lockReason: AUTHOR_LOCK_REASON }),
                });
                expect(() => removeLane(lane, { ...removal.port, ignored: () => ignored })).toThrow(
                    /worktree contains ignored data/
                );
                expect(removal.calls).not.toContain(`unlock:${lane}`);
                expect(removal.calls).not.toContain(`remove:${lane}`);
            });
        }
    );

    it(
        'refuses stranding for a raw ignored leaf whose backslash looks like a separator',
        { timeout: realGitCaseTimeout(4) },
        () => {
            withBackslashIgnoredLane(({ repository, lane, ignored }) => {
                expect(ignored).toContain('node_modules\\receipt.json');
                expect(ignored).toContain('node_modules/');

                const stranding = fakeStrandPort({
                    root: repository,
                    lane: worktree({ path: lane, locked: true, lockReason: AUTHOR_LOCK_REASON }),
                });
                expect(() => strandLane(lane, 'fixture', { ...stranding.port, ignored: () => ignored })).toThrow(
                    /worktree contains ignored data/
                );
                expect(stranding.receipts).toEqual([]);
                expect(stranding.calls).not.toContain(`unlock:${lane}`);
                expect(stranding.calls).not.toContain(`remove:${lane}`);
                expect(stranding.calls).not.toContain('branch:-D:feat/work');
            });
        }
    );

    it(
        'refuses removal before unlock when the first ignored pathname starts with a line feed',
        { timeout: realGitCaseTimeout(6) },
        () => {
            withLeadingLineFeedIgnoredLane(({ repository, lane, ignored }) => {
                const { port, calls } = fakePort({
                    root: repository,
                    lane: worktree({ path: lane, locked: true, lockReason: AUTHOR_LOCK_REASON }),
                });

                expect(ignored).toContain('node_modules/');
                expect(() =>
                    removeLane(lane, {
                        ...port,
                        ignored: () => ignored,
                        clearGuardFailure: () => calls.push('clearGuardFailure'),
                    })
                ).toThrow(/worktree contains ignored data/);
                expect(ignored).toContain('\ndist/receipt.json');
                expect(calls).not.toContain(`unlock:${lane}`);
                expect(calls).not.toContain(`remove:${lane}`);
                expect(calls).not.toContain('clearGuardFailure');
            });
        }
    );

    it(
        'refuses stranding before receipt or branch deletion when the first pathname starts with a line feed',
        { timeout: realGitCaseTimeout(6) },
        () => {
            withLeadingLineFeedIgnoredLane(({ repository, lane, ignored }) => {
                const { port, calls, receipts } = fakeStrandPort({
                    root: repository,
                    lane: worktree({ path: lane, locked: true, lockReason: AUTHOR_LOCK_REASON }),
                });

                expect(ignored).toContain('node_modules/');
                expect(() => strandLane(lane, 'fixture', { ...port, ignored: () => ignored })).toThrow(
                    /worktree contains ignored data/
                );
                expect(ignored).toContain('\ndist/receipt.json');
                expect(receipts).toEqual([]);
                expect(calls).not.toContain(`unlock:${lane}`);
                expect(calls).not.toContain(`remove:${lane}`);
                expect(calls).not.toContain('branch:-D:feat/work');
            });
        }
    );

    it(
        'refuses removal before unlocking a protected path containing a line feed',
        { timeout: realGitCaseTimeout(4) },
        () => {
            withUnusualIgnoredLane(({ repository, lane, ignored }) => {
                const { port, calls } = fakePort({
                    root: repository,
                    lane: worktree({ path: lane, locked: true, lockReason: AUTHOR_LOCK_REASON }),
                });

                expect(ignored).toContain('node_modules/');
                expect(() =>
                    removeLane(lane, {
                        ...port,
                        ignored: () => ignored,
                        clearGuardFailure: () => calls.push('clearGuardFailure'),
                    })
                ).toThrow(/worktree contains ignored data/);
                expect(ignored).toContain('.agents/records\n/dist/receipt.json');
                expect(calls).not.toContain(`unlock:${lane}`);
                expect(calls).not.toContain(`remove:${lane}`);
                expect(calls).not.toContain('clearGuardFailure');
                expect(prunableEntries(ignored)).toEqual(['node_modules/']);
            });
        }
    );

    it('refuses stranding before writing a receipt or deleting the branch', { timeout: realGitCaseTimeout(4) }, () => {
        withUnusualIgnoredLane(({ repository, lane, ignored }) => {
            const { port, calls, receipts } = fakeStrandPort({
                root: repository,
                lane: worktree({ path: lane, locked: true, lockReason: AUTHOR_LOCK_REASON }),
            });

            expect(ignored).toContain('node_modules/');
            expect(() => strandLane(lane, 'fixture', { ...port, ignored: () => ignored })).toThrow(
                /worktree contains ignored data/
            );
            expect(ignored).toContain('.agents/records\n/dist/receipt.json');
            expect(receipts).toEqual([]);
            expect(calls).not.toContain(`unlock:${lane}`);
            expect(calls).not.toContain(`remove:${lane}`);
            expect(calls).not.toContain('branch:-D:feat/work');
        });
    });
});

describe('isExpectedReviewLaneName', () => {
    it.each([
        ['review', true],
        ['review-1976', true],
        ['review_1976', true],
        ['review-1976-slug', true],
        ['review-provider-stream', true],
        ['agent-1976-review', true],
        ['agent_1976_review', true],
        ['REVIEW-1976', true],
        ['feature', false],
        ['agent-1976', false],
        ['review1976', false],
        ['1976review', false],
        ['', false],
    ])('evaluates %s as expected review lane name: %s', (name, expected) => {
        expect(isExpectedReviewLaneName(name)).toBe(expected);
    });
});

describe('isExpectedReviewLanePath', () => {
    it.each([
        ['/repo/.agents/review-worktrees/1976-probe', true],
        ['/repo/.agents/review-worktrees', false],
        ['/repo/.agents/review-worktrees/nested/probe', false],
        ['/repo/.agents/worktrees/review', true],
        ['/repo/.agents/worktrees/review-1976', true],
        ['/repo/.agents/worktrees/review_1976', true],
        ['/repo/.agents/worktrees/review-1976-slug', true],
        ['/repo/.agents/worktrees/review-provider-stream', true],
        ['/repo/.agents/worktrees/agent-1976-review', true],
        ['/repo/.agents/worktrees/review/1976', true],
        ['/repo/.agents/worktrees/review/provider-stream', true],
        ['/repo/.agents/worktrees/feature', false],
        ['/repo/.agents/worktrees/agent-1976', false],
        ['/repo/.agents/worktrees', false],
        ['/repo', false],
        ['/tmp/review-1976', false],
        ['/repo/.agents/worktrees/other/1976', false],
        ['/repo/.agents/worktrees/review/1976/nested', false],
        ['/repo/.agents/review-worktrees/..probe', true],
        ['/repo/.agents/worktrees/..-review', true],
        ['/repo/.agents/worktrees-review/review', false],
    ])('evaluates %s as expected review lane path under /repo: %s', (path, expected) => {
        expect(isExpectedReviewLanePath(path, '/repo')).toBe(expected);
    });

    it.skipIf(sep !== '/').each([
        ['/repo/.agents/worktrees/review\\arbitrary', false],
        ['/repo/.agents/worktrees/review-foo\\bar', true],
        ['/repo/.agents/review-worktrees/a\\b', true],
    ])('treats literal backslash in %s as filename character on POSIX: %s', (path, expected) => {
        expect(isExpectedReviewLanePath(path, '/repo')).toBe(expected);
    });
});

describe('inside', () => {
    it.each([
        ['/repo', '/repo', true],
        ['/repo', '/repo/lane/scripts', true],
        ['/repo', '/repo/..cache/file', true],
        ['/repo', '/repo/..', false],
        ['/repo', '/repo/../other', false],
        ['/repo', '/repo-sibling/file', false],
        ['/repo/lane', '/repo', false],
    ])('evaluates %s containing %s: %s', (parent, candidate, expected) => {
        expect(inside(parent, candidate)).toBe(expected);
    });
});

describe('parseReviewLanePrNumber', () => {
    it.each([
        ['review-1976', 1976],
        ['review_1976', 1976],
        ['review-1976-slug', 1976],
        ['agent-1976-review', 1976],
        ['1976', 1976],
        ['review', undefined],
        ['review-provider-stream', undefined],
        ['feature', undefined],
        ['', undefined],
    ])('parses PR number from %s: %s', (name, expected) => {
        expect(parseReviewLanePrNumber(name)).toBe(expected);
    });
});

describe('lane removal', () => {
    it('recognizes an aliased registered lane while preserving aliased safety boundaries', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-'));
        const aliasParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-link-'));
        const worktreeParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-agent-root-'));
        const alias = join(aliasParent, 'repository');
        const worktreeRoot = join(worktreeParent, 'worktrees');
        const lane = join(worktreeRoot, 'feature');
        try {
            mkdirSync(join(lane, 'scripts'), { recursive: true });
            mkdirSync(join(repository, '.agents'), { recursive: true });
            symlinkSync(worktreeRoot, join(repository, '.agents/worktrees'), 'dir');
            symlinkSync(repository, alias, 'dir');
            const canonicalLane = realpathSync(lane);
            const canonicalAgentRoot = realpathSync(join(repository, '.agents/worktrees'));
            const aliasedLane = join(alias, '.agents/worktrees/feature');

            const admitted = fakePort({ root: alias, lane: worktree({ path: canonicalLane }) });
            removeLane(canonicalLane, admitted.port);
            expect(admitted.calls).toContain(`remove:${canonicalLane}`);

            const primary = fakePort({ root: alias });
            expect(() => removeLane(repository, primary.port)).toThrow(/primary/);

            const agentRootPort = fakePort({
                root: alias,
                lane: worktree({ path: canonicalAgentRoot }),
            });
            expect(() => removeLane(canonicalAgentRoot, agentRootPort.port)).toThrow(/not an agent worktree/);

            const active = fakePort({
                root: alias,
                lane: worktree({ path: canonicalLane }),
                currentDirectory: join(aliasedLane, 'scripts'),
            });
            expect(() => removeLane(canonicalLane, active.port)).toThrow(/active worktree/);
        } finally {
            rmSync(aliasParent, { recursive: true, force: true });
            rmSync(worktreeParent, { recursive: true, force: true });
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('refuses multiple registered aliases for one canonical lane', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-duplicate-'));
        const aliasParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-duplicate-link-'));
        const alias = join(aliasParent, 'repository');
        const lane = join(repository, '.agents/worktrees/feature');
        try {
            mkdirSync(lane, { recursive: true });
            symlinkSync(repository, alias, 'dir');
            const canonicalLane = realpathSync(lane);
            const aliasedLane = join(alias, '.agents/worktrees/feature');
            const registered = worktree({
                path: canonicalLane,
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const { port, calls } = fakePort({ root: repository, lane: registered });
            port.worktrees = () => [
                worktree({ path: repository, branch: 'main' }),
                registered,
                { ...registered, path: aliasedLane },
            ];

            expect(() => removeLane(canonicalLane, port)).toThrow(/does not identify one registered worktree/);
            expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
        } finally {
            rmSync(aliasParent, { recursive: true, force: true });
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('refuses a removal when the later worktree snapshot changes registered alias', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-snapshot-'));
        const aliasParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-snapshot-link-'));
        const alias = join(aliasParent, 'repository');
        const lane = join(repository, '.agents/worktrees/feature');
        try {
            mkdirSync(lane, { recursive: true });
            symlinkSync(repository, alias, 'dir');
            const canonicalLane = realpathSync(lane);
            const first = worktree({
                path: join(alias, '.agents/worktrees/feature'),
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const later = worktree({
                path: canonicalLane,
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const { port, calls } = fakePort({ root: repository, lane: first });
            let reads = 0;
            port.worktrees = () => {
                reads += 1;
                return [worktree({ path: repository, branch: 'main' }), reads > 2 ? later : first];
            };

            expect(() => removeLane(canonicalLane, port)).toThrow(/identity changed during removal/);
            expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
        } finally {
            rmSync(aliasParent, { recursive: true, force: true });
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('refuses a removal when the final snapshot registers the same canonical lane twice', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-remove-duplicate-'));
        const aliasParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-remove-duplicate-link-'));
        const alias = join(aliasParent, 'repository');
        const lane = join(repository, '.agents/worktrees/feature');
        try {
            mkdirSync(lane, { recursive: true });
            symlinkSync(repository, alias, 'dir');
            const canonicalLane = realpathSync(lane);
            const first = worktree({
                path: join(alias, '.agents/worktrees/feature'),
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const duplicate = worktree({
                path: canonicalLane,
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const { port, calls } = fakePort({ root: repository, lane: first });
            let reads = 0;
            port.worktrees = () => {
                reads += 1;
                return [worktree({ path: repository, branch: 'main' }), first, ...(reads > 2 ? [duplicate] : [])];
            };

            expect(() => removeLane(canonicalLane, port)).toThrow(/identity changed during removal/);
            expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
        } finally {
            rmSync(aliasParent, { recursive: true, force: true });
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('refuses a strand when the later worktree snapshot changes registered alias', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-strand-snapshot-'));
        const aliasParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-strand-snapshot-link-'));
        const alias = join(aliasParent, 'repository');
        const lane = join(repository, '.agents/worktrees/feature');
        try {
            mkdirSync(lane, { recursive: true });
            symlinkSync(repository, alias, 'dir');
            const canonicalLane = realpathSync(lane);
            const first = worktree({
                path: join(alias, '.agents/worktrees/feature'),
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const later = worktree({
                path: canonicalLane,
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const { port, calls, receipts } = fakeStrandPort({ root: repository, lane: first });
            let reads = 0;
            port.worktrees = () => {
                reads += 1;
                return [worktree({ path: repository, branch: 'main' }), reads > 2 ? later : first];
            };

            expect(() => strandLane(canonicalLane, 'registered identity changed', port)).toThrow(
                /identity changed during stranding/
            );
            expect(receipts).toEqual([]);
            expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
        } finally {
            rmSync(aliasParent, { recursive: true, force: true });
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('refuses a strand when the final snapshot registers the same canonical lane twice', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-strand-duplicate-'));
        const aliasParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-alias-strand-duplicate-link-'));
        const alias = join(aliasParent, 'repository');
        const lane = join(repository, '.agents/worktrees/feature');
        try {
            mkdirSync(lane, { recursive: true });
            symlinkSync(repository, alias, 'dir');
            const canonicalLane = realpathSync(lane);
            const first = worktree({
                path: join(alias, '.agents/worktrees/feature'),
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const duplicate = worktree({
                path: canonicalLane,
                locked: true,
                lockReason: 'active:sourdaw-author',
            });
            const { port, calls, receipts } = fakeStrandPort({ root: repository, lane: first });
            let reads = 0;
            port.worktrees = () => {
                reads += 1;
                return [worktree({ path: repository, branch: 'main' }), first, ...(reads > 2 ? [duplicate] : [])];
            };

            expect(() => strandLane(canonicalLane, 'duplicate registered identity', port)).toThrow(
                /identity changed during stranding/
            );
            expect(receipts).toEqual([]);
            expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('branch:-D:'))).toBe(false);
        } finally {
            rmSync(aliasParent, { recursive: true, force: true });
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('removes a clean inactive lane after two stable reads', () => {
        const { port, calls } = fakePort();

        removeLane(target, port);

        expect(calls).toEqual([
            'fetch',
            `lock:${target}`,
            `unlock:${target}`,
            `remove:${target}`,
            'clearGuardFailure:feature',
        ]);
    });

    it.each(['feature/still-open', null, undefined])(
        'requires explicit main-base proof on every removal route: %s',
        (baseRefName) => {
            const author = fakePort({ pullRequests: [pullRequest({ baseRefName })] });
            expect(() => removeLane(target, author.port)).toThrow('not proven merged into main');
            expect(author.calls).not.toContain(`remove:${target}`);
            const review = fakePort({
                lane: worktree({ path: reviewTarget, detached: true, branch: undefined }),
                commitPullRequests: [pullRequest({ number: 1976, baseRefName })],
            });
            expect(() => removeLane(reviewTarget, review.port)).toThrow('not proven merged into main');
            expect(review.calls).not.toContain(`remove:${reviewTarget}`);
            const superseded = fakePort({
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt()],
                replacement: { baseRefName },
            });
            expect(() => removeLane(target, superseded.port)).toThrow('not proven merged into main');
            expect(superseded.calls).not.toContain(`remove:${target}`);
        }
    );

    it.each([undefined, null, '', ' ', 'not-a-timestamp', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z'])(
        'requires a valid merge timestamp on every removal route: %s',
        (mergedAt) => {
            const author = fakePort({ pullRequests: [pullRequest({ mergedAt })] });
            expect(() => removeLane(target, author.port)).toThrow();
            expect(author.calls).not.toContain(`remove:${target}`);
            const review = fakePort({
                lane: worktree({ path: reviewTarget, detached: true, branch: undefined }),
                commitPullRequests: [pullRequest({ number: 1976, mergedAt })],
            });
            expect(() => removeLane(reviewTarget, review.port)).toThrow('not merged');
            expect(review.calls).not.toContain(`remove:${reviewTarget}`);
            const superseded = fakePort({
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt()],
                replacement: { mergedAt },
            });
            expect(() => removeLane(target, superseded.port)).toThrow('which is not merged');
            expect(superseded.calls).not.toContain(`remove:${target}`);
        }
    );

    it.each(['author', 'review', 'replacement'])(
        'refuses a main-base transition between ownership reads for %s',
        (route) => {
            const targetPath = route === 'review' ? reviewTarget : target;
            const fake = fakePort({
                lane: worktree({
                    path: targetPath,
                    ...(route === 'review' ? { detached: true, branch: undefined } : {}),
                }),
                comments: [supersessionReceipt()],
            });
            let reads = 0;
            const baseRefName = () => (++reads === 1 ? 'main' : 'feature/still-open');
            fake.port.pullRequests = () => [
                route === 'replacement' ? supersededPullRequest() : pullRequest({ baseRefName: baseRefName() }),
            ];
            fake.port.commitPullRequests = () => [pullRequest({ number: 1976, baseRefName: baseRefName() })];
            fake.port.replacement = (number) => ({
                number,
                state: 'MERGED',
                baseRefName: baseRefName(),
                mergedAt: '2026-08-20T00:00:00Z',
            });
            expect(() => removeLane(targetPath, fake.port)).toThrow('not proven merged into main');
            expect(fake.calls).not.toContain(`remove:${targetPath}`);
        }
    );

    it('binds the merge timestamp across both ownership reads', () => {
        const fake = fakePort();
        let reads = 0;
        fake.port.pullRequests = () => [
            pullRequest({ mergedAt: ++reads === 1 ? '2026-08-20T00:00:00Z' : '2026-08-21T00:00:00Z' }),
        ];
        expect(() => removeLane(target, fake.port)).toThrow('worktree authority changed during removal');
        expect(fake.calls).not.toContain(`remove:${target}`);
    });

    describe('a branch name reused by several pull requests', () => {
        const spent = () => pullRequest({ number: 6717, headRefOid: 'older-head' });
        const current = (overrides: Partial<PullRequest> = {}) => pullRequest({ number: 6830, ...overrides });

        it('removes the lane when its head is the head of exactly one of them', () => {
            const { port, calls } = fakePort({ pullRequests: [spent(), current()] });

            removeLane(target, port);

            expect(calls).toContain(`remove:${target}`);
        });

        it.each([
            ['no pull request', [], /pull request/],
            [
                'none heading at the lane head',
                [spent(), pullRequest({ number: 6830, headRefOid: 'other-head' })],
                /does not identify one pull request at head head/,
            ],
            [
                'two heading at the lane head',
                [current(), pullRequest({ number: 6831 })],
                /one pull request at head head/,
            ],
            [
                'the selected one open',
                [spent(), current({ state: 'OPEN', mergedAt: null })],
                /PR #6830 is still active/,
            ],
            [
                'the selected one closed unmerged',
                [spent(), current({ state: 'CLOSED', mergedAt: null })],
                /PR #6830 is closed without a superses/,
            ],
            [
                'the selected one from a fork',
                [spent(), current({ headRepository: 'jcosta33/fork' })],
                /PR #6830 is foreign/,
            ],
        ])('still refuses with %s', (_name, pullRequests, message) => {
            const { port, calls } = fakePort({ pullRequests });

            expect(() => removeLane(target, port)).toThrow(message);
            expect(calls).not.toContain(`remove:${target}`);
        });
    });

    it('accepts a pruned remote branch when local and merged GitHub heads agree', () => {
        const { port, calls } = fakePort({ remoteHead: null });

        removeLane(target, port);

        expect(calls).toContain(`remove:${target}`);
    });

    it.each([
        ['primary', root, {}, /primary/],
        [
            'agent root',
            `${root}/.agents/worktrees`,
            { lane: worktree({ path: `${root}/.agents/worktrees` }) },
            /not an agent/,
        ],
        ['outside', '/tmp/feature', { lane: worktree({ path: '/tmp/feature' }) }, /not an agent worktree/],
        ['active', target, { currentDirectory: `${target}/scripts` }, /active worktree/],
        ['active in a dot-dot-prefixed child', target, { currentDirectory: `${target}/..cache` }, /active worktree/],
        ['other process', target, { active: true }, /active in another process/],
        ['locked', target, { lane: worktree({ locked: true }) }, /locked or shared/],
        ['detached', target, { lane: worktree({ branch: undefined, detached: true }) }, /ownership is unknown/],
        ['dirty', target, { dirty: true }, /dirty/],
        ['ignored data', target, { ignored: ['.env'] }, /ignored data/],
        ['operation', target, { operation: 'rebase' }, /active rebase/],
        ['open PR', target, { pullRequests: [pullRequest({ state: 'OPEN', mergedAt: null })] }, /still active/],
        [
            'open draft PR',
            target,
            { pullRequests: [pullRequest({ state: 'OPEN', mergedAt: null, isDraft: true })] },
            /still active/,
        ],
        ['foreign repository', target, { pullRequests: [pullRequest({ headRepository: 'jcosta33/fork' })] }, /foreign/],
        ['reused branch', target, { pullRequests: [pullRequest(), pullRequest({ number: 43 })] }, /one pull request/],
        ['moved remote', target, { remoteHead: 'moved' }, /ownership is unproven/],
        [
            'merged PR with a mismatched head',
            target,
            { pullRequests: [pullRequest({ headRefOid: 'ahead' })] },
            /ownership is unproven/,
        ],
        [
            'superseded PR with a mismatched head',
            target,
            {
                remoteHead: null,
                pullRequests: [supersededPullRequest({ headRefOid: 'ahead' })],
                comments: [supersessionReceipt(99)],
            },
            /ownership is unproven/,
        ],
        [
            'open PR on detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                commitPullRequests: [pullRequest({ number: 1976, state: 'OPEN', mergedAt: null })],
            },
            /still active/,
        ],
        [
            'unmerged closed PR on detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                commitPullRequests: [pullRequest({ number: 1976, state: 'CLOSED', mergedAt: null })],
            },
            /not merged/,
        ],
        [
            'foreign repository PR on detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                commitPullRequests: [pullRequest({ number: 1976, headRepository: 'jcosta33/fork' })],
            },
            /foreign/,
        ],
        [
            'head mismatch on detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                commitPullRequests: [pullRequest({ number: 1976, headRefOid: 'ahead' })],
            },
            /head ownership is unproven/,
        ],
        [
            'lane PR number mismatch on detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                commitPullRequests: [pullRequest({ number: 9999, headRefOid: 'head' })],
            },
            /does not match lane PR/,
        ],
        [
            'dirty detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                dirty: true,
                commitPullRequests: [pullRequest({ number: 1976 })],
            },
            /dirty/,
        ],
        [
            'active detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                active: true,
                commitPullRequests: [pullRequest({ number: 1976 })],
            },
            /active in another process/,
        ],
        [
            'unsafe ignored data in detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                ignored: ['.env'],
                commitPullRequests: [pullRequest({ number: 1976 })],
            },
            /ignored data/,
        ],
        [
            'active operation in detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                operation: 'rebase',
                commitPullRequests: [pullRequest({ number: 1976 })],
            },
            /active/,
        ],
        [
            'ambiguous commit PRs on detached review',
            `${root}/.agents/worktrees/review-provider-stream`,
            {
                lane: worktree({
                    path: `${root}/.agents/worktrees/review-provider-stream`,
                    branch: undefined,
                    detached: true,
                }),
                commitPullRequests: [pullRequest({ number: 100 }), pullRequest({ number: 101 })],
            },
            /does not identify one pull request/,
        ],
        [
            'unrecorded merge timestamp on detached review',
            reviewTarget,
            {
                lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
                commitPullRequests: [pullRequest({ number: 1976, state: 'MERGED', mergedAt: null })],
            },
            /not merged/,
        ],
    ])('rejects a %s lane', (_case, path, input, message) => {
        const { port, calls } = fakePort(input);

        expect(() => removeLane(path, port)).toThrow(message);
        expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
    });

    /**
     * `pr:supersede` closes the old pull request unmerged, so state alone reads the same as an
     * abandoned lane. The receipt it leaves is the only thing that separates them, and the lane
     * holds a share of the shared author lock until removal succeeds.
     */
    it('removes a superseded lane whose replacement merged', () => {
        const { port, calls } = fakePort({
            pullRequests: [supersededPullRequest({ baseRefName: 'feature/old-parent' })],
            comments: [supersessionReceipt(99)],
        });

        let thrown: unknown;
        try {
            removeLane(target, port);
        } catch (error) {
            thrown = error;
        }

        expect(thrown, 'a superseded lane, and the share of the author lock it holds, stayed stranded').toBeUndefined();
        expect(calls).toContain('comments:42');
        expect(calls).toContain('replacement:99');
        expect(calls).toContain(`remove:${target}`);
    });

    it('removes a superseded lane carrying a head-bound receipt matching the pull request head', () => {
        const boundHead = 'a'.repeat(40);
        const { port, calls } = fakePort({
            lane: worktree({ head: boundHead }),
            remoteHead: boundHead,
            pullRequests: [supersededPullRequest({ headRefOid: boundHead })],
            comments: [supersessionReceipt(99, {}, boundHead)],
            stateEvents: [stateEvent('closed', { createdAt: '2026-08-15T00:00:00Z' })],
        });

        removeLane(target, port);

        expect(calls).toContain('stateEvents:42');
        expect(calls).toContain(`remove:${target}`);
    });

    it('removes a superseded lane reopened only before its receipt was posted', () => {
        const { port, calls } = fakePort({
            pullRequests: [supersededPullRequest()],
            comments: [supersessionReceipt(99)],
            stateEvents: [
                stateEvent('reopened', { createdAt: '2026-08-14T23:59:59Z' }),
                stateEvent('closed', { createdAt: '2026-08-15T00:00:00Z' }),
            ],
        });

        removeLane(target, port);

        expect(calls).toContain('stateEvents:42');
        expect(calls).toContain(`remove:${target}`);
    });

    /**
     * `supersessionReplacement` returns `undefined` for a comment that is not receipt-shaped, and
     * that entry must not still count toward the receipt total: one parsed receipt plus one
     * unrelated author-bot comment is one receipt, not two.
     */
    it('removes a superseded lane carrying one valid receipt alongside an unrelated author-bot comment', () => {
        const { port, calls } = fakePort({
            pullRequests: [supersededPullRequest()],
            comments: [supersessionReceipt(99), supersessionReceipt(99, { body: 'Thanks for the update!' })],
        });

        let thrown: unknown;
        try {
            removeLane(target, port);
        } catch (error) {
            thrown = error;
        }

        expect(thrown, 'a valid receipt was outvoted by an unparsed comment').toBeUndefined();
        expect(calls).toContain(`remove:${target}`);
    });

    /**
     * The draft flag says nothing about whether the work landed. `pr:supersede` can close a draft
     * pull request against a genuinely merged replacement, and that lane must be removable through
     * the same receipt path a non-draft superseded lane uses.
     */
    it('removes a superseded draft carrying a valid receipt naming a merged replacement', () => {
        const { port, calls } = fakePort({
            pullRequests: [supersededPullRequest({ isDraft: true })],
            comments: [supersessionReceipt(99)],
        });

        let thrown: unknown;
        try {
            removeLane(target, port);
        } catch (error) {
            thrown = error;
        }

        expect(
            thrown,
            'a superseded draft, and the share of the author lock it holds, stayed stranded'
        ).toBeUndefined();
        expect(calls).toContain(`remove:${target}`);
    });

    it.each([
        [
            'closed with no receipt at all',
            { pullRequests: [supersededPullRequest()], comments: [] },
            /closed without a supersession receipt/,
        ],
        [
            'closed draft with no receipt',
            { pullRequests: [supersededPullRequest({ isDraft: true })], comments: [] },
            /closed without a supersession receipt/,
        ],
        [
            'closed carrying an unrelated author-bot comment',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99, { body: 'Done' })],
            },
            /closed without a supersession receipt/,
        ],
        [
            'closed carrying a receipt nobody trusted wrote',
            {
                pullRequests: [supersededPullRequest()],
                comments: [
                    supersessionReceipt(99, {
                        authorNodeId: 'U_drive-by',
                        authorLogin: 'drive-by',
                        authorType: 'User',
                    }),
                ],
            },
            /closed without a supersession receipt/,
        ],
        [
            'closed carrying a receipt from a different installed app',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99, { authorNodeId: 'BOT_other', authorLogin: 'other-app[bot]' })],
            },
            /closed without a supersession receipt/,
        ],
        [
            'closed carrying a receipt written by a human impersonating the bot login',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99, { authorType: 'User' })],
            },
            /closed without a supersession receipt/,
        ],
        [
            'closed carrying two receipts that disagree',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99), supersessionReceipt(100)],
            },
            /closed without a supersession receipt/,
        ],
        [
            'superseded by a pull request that never merged',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                replacement: { state: 'CLOSED', mergedAt: null },
            },
            /superseded by #99, which is not merged/,
        ],
        [
            'superseded by a pull request whose merge is unrecorded',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                replacement: { state: 'MERGED', mergedAt: null },
            },
            /superseded by #99, which is not merged/,
        ],
        [
            'superseded by a different pull request than the one GitHub answered with',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                replacement: { number: 98 },
            },
            /superseded by #99, which is not merged/,
        ],
        [
            'closed naming itself as its own replacement',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(42)],
            },
            /names itself as its replacement/,
        ],
        [
            'carrying a head-bound receipt for a different head',
            {
                lane: worktree({ head: 'a'.repeat(40) }),
                remoteHead: 'a'.repeat(40),
                pullRequests: [supersededPullRequest({ headRefOid: 'a'.repeat(40) })],
                comments: [supersessionReceipt(99, {}, 'b'.repeat(40))],
            },
            new RegExp(`supersession receipt is bound to head ${'b'.repeat(40)}, not ${'a'.repeat(40)}$`),
        ],
        [
            'closed by a human after its receipt',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [stateEvent('closed', { actorType: 'User', actorNodeId: 'U_human', actorLogin: 'human' })],
            },
            /: PR #42 was not closed by the author App after its supersession receipt$/,
        ],
        [
            'closed by a foreign bot after its receipt',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [stateEvent('closed', { actorNodeId: 'BOT_other', actorLogin: 'other[bot]' })],
            },
            /: PR #42 was not closed by the author App after its supersession receipt$/,
        ],
        [
            'with no close event at or after its receipt',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [stateEvent('closed', { createdAt: '2026-08-14T23:59:59Z' })],
            },
            /: PR #42 was not closed after its supersession receipt$/,
        ],
        [
            'with duplicate close events at or after its receipt',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [
                    stateEvent('closed', { createdAt: '2026-08-15T00:00:00Z' }),
                    stateEvent('closed', { createdAt: '2026-08-15T00:00:01Z' }),
                ],
            },
            /: PR #42 was not closed by the author App after its supersession receipt$/,
        ],
        [
            'with an unreadable close timestamp',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [stateEvent('closed', { createdAt: null })],
            },
            /: PR #42 close history has an unreadable timestamp$/,
        ],
        [
            'reopened, pushed to and closed again after its receipt',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [
                    stateEvent('reopened', { createdAt: '2026-08-10T00:00:00Z' }),
                    stateEvent('reopened', { createdAt: '2026-08-16T09:30:00Z' }),
                    stateEvent('closed', { createdAt: '2026-08-16T09:31:00Z' }),
                ],
            },
            /: PR #42 was reopened after its supersession receipt$/,
        ],
        [
            'reopened in the same second its receipt was posted',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [
                    stateEvent('reopened', { createdAt: '2026-08-15T00:00:00Z' }),
                    stateEvent('closed', { createdAt: '2026-08-15T00:00:01Z' }),
                ],
            },
            /: PR #42 was reopened after its supersession receipt$/,
        ],
        [
            'carrying a receipt without a creation time',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99, { createdAt: null })],
            },
            /: PR #42 supersession receipt has no readable timestamp$/,
        ],
        [
            'carrying a receipt with an unparseable creation time',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99, { createdAt: 'yesterday' })],
            },
            /: PR #42 supersession receipt has no readable timestamp$/,
        ],
        [
            'whose reopen history carries an unreadable time',
            {
                pullRequests: [supersededPullRequest()],
                comments: [supersessionReceipt(99)],
                stateEvents: [stateEvent('reopened', { createdAt: '' }), stateEvent('closed')],
            },
            /: PR #42 reopen history has an unreadable timestamp$/,
        ],
    ])('refuses to remove a lane %s', (_case, input, message) => {
        const { port, calls } = fakePort(input);

        let thrown: unknown;
        try {
            removeLane(target, port);
        } catch (error) {
            thrown = error;
        }

        expect(calls, 'a lane holding unmerged work was removed and the work discarded').not.toContainEqual(
            expect.stringMatching(/^remove:/)
        );
        expect(String(thrown)).toMatch(message);
    });

    /**
     * A supersession receipt says the work moved, not that the lane is finished. Everything a
     * merged lane must still prove — clean tree, idle, own head — has to hold on this path too.
     */
    it('holds a superseded lane to every other removal condition', () => {
        const { port, calls } = fakePort({
            pullRequests: [supersededPullRequest()],
            comments: [supersessionReceipt(99)],
            dirty: true,
        });

        expect(() => removeLane(target, port)).toThrow(/dirty/);
        expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
    });

    it('recovers only its own stale PID lock', () => {
        const { port, calls } = fakePort({
            lane: worktree({ locked: true, lockReason: 'lane-remove:2147483647' }),
            alive: false,
        });

        removeLane(target, port);

        expect(calls).toEqual([
            'fetch',
            `unlock:${target}`,
            `lock:${target}`,
            `unlock:${target}`,
            `remove:${target}`,
            'clearGuardFailure:feature',
        ]);
    });

    it('removes an author-locked lane without dropping the lock on failure', () => {
        const { port, calls } = fakePort({
            lane: worktree({ locked: true, lockReason: 'active:sourdaw-author' }),
            dirty: true,
        });

        expect(() => removeLane(target, port)).toThrow(/dirty/);
        expect(calls).toEqual(['fetch']);
        expect(calls.some((call) => call.startsWith('unlock:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
    });

    it('unlocks an author lock only after successful removal', () => {
        const { port, calls } = fakePort({
            lane: worktree({ locked: true, lockReason: 'active:sourdaw-author' }),
        });

        removeLane(target, port);

        expect(calls).toEqual(['fetch', `unlock:${target}`, `remove:${target}`, 'clearGuardFailure:feature']);
    });

    it.each([
        ['review-1976', 1976],
        ['review-1976-slug', 1976],
        ['review-provider-stream', 100],
        ['agent-1976-review', 1976],
    ])('removes a clean detached review worktree %s with matching merged PR', (laneName, prNumber) => {
        const lanePath = `${root}/.agents/worktrees/${laneName}`;
        const { port, calls } = fakePort({
            lane: worktree({
                path: lanePath,
                branch: undefined,
                detached: true,
            }),
            commitPullRequests: [pullRequest({ number: prNumber, headRefOid: 'head' })],
        });

        removeLane(lanePath, port);

        expect(calls).toEqual([
            'fetch',
            `lock:${lanePath}`,
            `unlock:${lanePath}`,
            `remove:${lanePath}`,
            `clearGuardFailure:${laneName}`,
        ]);
    });

    it('refuses a detached review lane whose head belongs to another pull request as lane state', () => {
        const { port, calls } = fakePort({
            lane: worktree({ path: reviewTarget, branch: undefined, detached: true }),
            commitPullRequests: [pullRequest({ number: 2000, headRefOid: 'head' })],
        });

        let thrown: unknown;
        try {
            removeLane(reviewTarget, port);
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBeInstanceOf(LaneSafetyRefusal);
        expect((thrown as Error).message).toBe('PR head head does not match lane PR #1976');
        expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
    });

    it('removes a real detached review worktree with matching merged PR', { timeout: realGitCaseTimeout(22) }, () => {
        withGitFixture(({ repository, git }) => {
            const reviewLane = join(repository, '.agents/worktrees/review-1976');
            mkdirSync(join(repository, '.agents/worktrees'), { recursive: true });
            const head = git(['rev-parse', 'HEAD']);
            git(['worktree', 'add', '--detach', reviewLane, head]);
            const resolvedLane = realpathSync(reviewLane);
            const port: LaneRemovalPort = {
                fetch: () => undefined,
                repository: () => 'jcosta33/sourdaw',
                currentDirectory: () => repository,
                worktrees: () => parseWorktrees(git(['worktree', 'list', '--porcelain', '-z'])),
                active: () => false,
                processAlive: () => true,
                dirty: (path) => git(['status', '--porcelain=v1', '--untracked-files=all'], path) !== '',
                ignored: () => [],
                operation: () => undefined,
                remoteHead: () => undefined,
                commitPullRequests: () => [
                    pullRequest({
                        number: 1976,
                        headRefOid: head,
                        state: 'MERGED',
                        mergedAt: '2026-08-20T00:00:00Z',
                    }),
                ],
                pullRequests: () => [
                    pullRequest({
                        number: 1976,
                        headRefOid: head,
                        state: 'MERGED',
                        mergedAt: '2026-08-20T00:00:00Z',
                    }),
                ],
                comments: () => [],
                stateEvents: () => [],
                replacement: (number) => ({
                    number,
                    state: 'MERGED',
                    baseRefName: 'main',
                    mergedAt: '2026-08-20T00:00:00Z',
                }),
                lock: (path) => {
                    git(['worktree', 'lock', '--reason', 'test', path]);
                },
                unlock: (path) => {
                    git(['worktree', 'unlock', path]);
                },
                remove: (path) => {
                    git(['worktree', 'remove', path]);
                },
                clearGuardFailure: (laneName) => clearGuardFailureReceipt(repository, laneName),
            };

            removeLane(resolvedLane, port);

            expect(existsSync(reviewLane)).toBe(false);
            expect(git(['worktree', 'list', '--porcelain', '-z'])).not.toContain(resolvedLane);
        });
    });
});

describe('lane stranding', () => {
    it('parses a strand target and its reason', () => {
        expect(parseStrandArgs(['--strand', target, '--reason', 'head was force-pushed after close'])).toEqual({
            target,
            reason: 'head was force-pushed after close',
        });
    });

    it.each([
        ['no reason at all', ['--strand', target]],
        ['a reason flag without text', ['--strand', target, '--reason']],
        ['an option where the target belongs', ['--strand', '--reason', 'why']],
        ['a blank reason', ['--strand', target, '--reason', '   ']],
    ])('refuses %s', (_case, args) => {
        expect(() => parseStrandArgs(args)).toThrow(/usage: pnpm lane:strand|non-empty --reason/);
    });

    /**
     * The stranded backlog this path exists for: a pull request GitHub reports closed with no
     * supersession receipt, which the strict gate must keep refusing. Stranding takes it with a
     * receipt naming the branch and head, so the force-deleted tip stays recoverable.
     */
    it('strands a lane the strict gate refuses, receipting before it destroys', () => {
        const strandedInput = {
            pullRequests: [supersededPullRequest()],
            comments: [],
        };
        const strict = fakeStrandPort(strandedInput);
        expect(() => removeLane(target, strict.port), 'the strict gate grew a hole').toThrow(
            /closed without a supersession receipt/
        );

        const { port, calls, receipts } = fakeStrandPort(strandedInput);
        let thrown: unknown;
        try {
            strandLane(target, 'branch was force-pushed after close; ownership unproven', port);
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBeUndefined();
        expect(calls).toEqual([
            'fetch',
            `lock:${target}`,
            'ref:refs/sourdaw/strands/feature:head',
            'receipt:feature',
            `unlock:${target}`,
            `remove:${target}`,
            'branch:-D:feat/work',
            'clearGuardFailure:feature',
            'log:stranded feature; receipt in .agents/lane-strands/feature.json, head kept at refs/sourdaw/strands/feature',
        ]);
        const receipt = JSON.parse(receipts[0]?.body ?? '{}') as {
            lane: string;
            path: string;
            branch: string;
            head: string;
            ref: string;
            reason: string;
            strandedAt: string;
        };
        expect(receipt).toMatchObject({
            lane: 'feature',
            path: target,
            branch: 'feat/work',
            head: 'head',
            ref: 'refs/sourdaw/strands/feature',
            reason: 'branch was force-pushed after close; ownership unproven',
        });
        expect(Number.isNaN(Date.parse(receipt.strandedAt))).toBe(false);
    });

    it('strands a branchless lane without querying pull requests and without deleting a branch', () => {
        const { port, calls, receipts } = fakeStrandPort({
            lane: worktree({ branch: undefined, detached: true }),
        });
        port.pullRequests = () => {
            throw new Error('a branchless lane has no pull requests to query');
        };

        strandLane(target, 'worktree left detached with no branch', port);

        const receipt = JSON.parse(receipts[0]?.body ?? '{}') as { branch: string | null };
        expect(receipt.branch).toBeNull();
        expect(calls).toContain(`remove:${target}`);
        expect(calls.some((call) => call.startsWith('branch:-D:'))).toBe(false);
    });

    /**
     * Lane directory names are deterministic, so a second lane can reuse a name the receipts
     * already record. Overwriting that receipt would erase the first abandonment's audit record
     * and the head that keeps its branch recoverable, so a differing head must refuse.
     */
    it('refuses a reused lane name whose receipt records a different head, keeping the first record', () => {
        const strandedInput = {
            pullRequests: [supersededPullRequest()],
            comments: [],
        };
        const first = fakeStrandPort(strandedInput);
        strandLane(target, 'first abandonment', first.port);
        const firstReceipt = first.receiptFiles.get('feature');
        expect(firstReceipt).toBeDefined();

        const second = fakeStrandPort({
            ...strandedInput,
            lane: worktree({ head: 'other-head' }),
        });
        second.receiptFiles.set('feature', firstReceipt ?? '');

        expect(() => strandLane(target, 'second abandonment under a spent name', second.port)).toThrow(
            'strand receipt for feature already records head head; refusing to overwrite it for head other-head'
        );

        expect(second.receiptFiles.get('feature'), "the first abandonment's record was overwritten").toBe(firstReceipt);
        expect(second.calls.some((call) => call.startsWith('receipt:'))).toBe(false);
        expect(second.calls.some((call) => call.startsWith('remove:'))).toBe(false);
        expect(second.calls.some((call) => call.startsWith('branch:-D:'))).toBe(false);
    });

    it('refuses a reused lane name whose receipt is unreadable, rather than guess at it', () => {
        const { port, receiptFiles } = fakeStrandPort({
            pullRequests: [supersededPullRequest()],
            comments: [],
        });
        receiptFiles.set('feature', 'corrupted receipt');

        expect(() => strandLane(target, 'attempt', port)).toThrow(/records no readable head/);
        expect(receiptFiles.get('feature')).toBe('corrupted receipt');
    });

    /**
     * The receipt is written before the worktree is removed, so a removal that fails leaves the
     * lane and its receipt behind. Retrying the same strand — same head — must succeed rather than
     * trip the conflict rule, or the receipt would shield its own lane from ever leaving.
     */
    it('allows the idempotent retry of a stranding whose removal failed', () => {
        const strand = fakeStrandPort({
            pullRequests: [supersededPullRequest()],
            comments: [],
        });
        let removalFails = true;
        const originalRemove = strand.port.remove;
        strand.port.remove = (path) => {
            if (removalFails) {
                throw new Error('worktree remove failed');
            }
            originalRemove(path);
        };

        expect(() => strandLane(target, 'retry after a failed removal', strand.port)).toThrow(/worktree remove failed/);
        expect(strand.receiptFiles.get('feature')).toBeDefined();

        removalFails = false;
        let thrown: unknown;
        try {
            strandLane(target, 'retry after a failed removal', strand.port);
        } catch (error) {
            thrown = error;
        }

        expect(thrown, 'a same-head retry was refused by its own receipt').toBeUndefined();
        expect(strand.calls.filter((call) => call.startsWith('receipt:'))).toHaveLength(2);
        expect(strand.calls.filter((call) => call.startsWith('ref:'))).toEqual([
            'ref:refs/sourdaw/strands/feature:head',
        ]);
        expect(strand.calls).toContain(`remove:${target}`);
        expect(strand.calls).toContain('branch:-D:feat/work');
    });

    it('refuses to move a strand ref that pins a different head, before receipting or destroying', () => {
        const strand = fakeStrandPort({ pullRequests: [supersededPullRequest()], comments: [] });
        strand.refs.set('refs/sourdaw/strands/feature', 'earlier-head');

        expect(() => strandLane(target, 'second abandonment under a spent name', strand.port)).toThrow(
            'strand ref refs/sourdaw/strands/feature already records head earlier-head; refusing to move it for head head'
        );

        expect(strand.refs.get('refs/sourdaw/strands/feature')).toBe('earlier-head');
        expect(strand.calls.some((call) => call.startsWith('receipt:'))).toBe(false);
        expect(strand.calls.some((call) => call.startsWith('remove:'))).toBe(false);
        expect(strand.calls.some((call) => call.startsWith('branch:-D:'))).toBe(false);
    });

    it(
        'refuses when another strand creates the same ref between reading and creating it',
        { timeout: realGitCaseTimeout(10) },
        () => {
            withGitFixture(({ repository, git }) => {
                const earlier = git(['rev-parse', 'HEAD']);
                git(['commit', '--allow-empty', '-m', 'stranded work']);
                const head = git(['rev-parse', 'HEAD']);
                const ref = 'refs/sourdaw/strands/feature';
                const native = shellPort(fixtureGitShell(repository), repository);
                const strand = fakeStrandPort({ lane: worktree({ head }), pullRequests: [supersededPullRequest()] });
                strand.port.readRef = (name) => {
                    const seen = native.readRef(name);
                    git(['update-ref', ref, earlier]);
                    return seen;
                };
                strand.port.createRef = native.createRef;

                expect(() => strandLane(target, 'racing strand', strand.port)).toThrow();

                expect(git(['rev-parse', ref])).toBe(earlier);
                expect(strand.receipts).toEqual([]);
                expect(strand.calls.some((call) => call.startsWith('remove:'))).toBe(false);
                expect(strand.calls.some((call) => call.startsWith('branch:-D:'))).toBe(false);
            });
        }
    );

    it('puts the author lock back when the native removal of an author-locked lane fails', () => {
        const strand = fakeStrandPort({
            lane: worktree({ locked: true, lockReason: AUTHOR_LOCK_REASON }),
            pullRequests: [supersededPullRequest()],
            comments: [],
        });
        const locks: Array<string | undefined> = [];
        const lock = strand.port.lock;
        strand.port.lock = (path, reason) => {
            locks.push(reason);
            lock(path, reason);
        };
        strand.port.remove = () => {
            throw new Error('worktree remove failed');
        };

        expect(() => strandLane(target, 'attempt', strand.port)).toThrow('worktree remove failed');

        expect(locks).toEqual([AUTHOR_LOCK_REASON]);
        expect(strand.port.worktrees()[1]?.locked, 'a failed strand left the author lane unlocked').toBe(true);
        expect(strand.calls.slice(-2)).toEqual([`unlock:${target}`, `lock:${target}`]);
    });

    it.each([
        ['dirty', { dirty: true }, /dirty/],
        [
            'holding an open pull request',
            { pullRequests: [pullRequest({ state: 'OPEN', mergedAt: null })] },
            /still active/,
        ],
        [
            'holding an open draft pull request',
            { pullRequests: [pullRequest({ state: 'OPEN', mergedAt: null, isDraft: true })] },
            /still active/,
        ],
        ['carrying ignored data of record', { ignored: ['.env'] }, /ignored data/],
        ['busy in another process', { active: true }, /active in another process/],
    ])('refuses to strand a lane %s', (_case, input, message) => {
        const { port, calls, receipts } = fakeStrandPort(input);

        expect(() => strandLane(target, 'attempt', port)).toThrow(message);
        expect(receipts, 'a refused strand still destroyed or receipted the lane').toEqual([]);
        expect(calls.some((call) => call.startsWith('remove:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('branch:-D:'))).toBe(false);
    });

    it('refuses the primary checkout', () => {
        const { port } = fakeStrandPort();

        expect(() => strandLane(root, 'attempt', port)).toThrow(/primary/);
    });

    /**
     * An author-locked lane holds a share of the shared author lock; a failed strand must not
     * release it, exactly as a failed removal does not.
     */
    it('holds an author-locked lane to the strand conditions without dropping the lock on failure', () => {
        const { port, calls } = fakeStrandPort({
            lane: worktree({ locked: true, lockReason: 'active:sourdaw-author' }),
            dirty: true,
        });

        expect(() => strandLane(target, 'attempt', port)).toThrow(/dirty/);
        expect(calls).toEqual(['fetch']);
    });

    it.each([
        ['an unpushed commit on its branch', false],
        ['a detached commit no branch holds', true],
    ])(
        'receipts and strands a real worktree holding %s, keeping the head reachable',
        { timeout: realGitCaseTimeout(31) },
        (_case, detached) => {
            withTempDirectory('sourdaw-lane-strand-', (repository) => {
                const lane = join(repository, '.agents/worktrees/feature');
                const git = (args: string[], cwd = repository) => runFixtureGit(args, { cwd });
                git(['init', '-b', 'main']);
                writeFileSync(join(repository, '.gitignore'), 'node_modules/\n.env\n');
                writeFileSync(join(repository, 'tracked.txt'), 'fixture\n');
                git(['add', '.']);
                git(['commit', '-m', 'fixture']);
                mkdirSync(join(repository, '.agents/worktrees'), { recursive: true });
                git(detached ? ['worktree', 'add', '--detach', lane] : ['worktree', 'add', lane, '-b', 'feat/work']);
                git(['commit', '--allow-empty', '-m', 'unlanded work'], lane);
                git(['worktree', 'lock', '--reason', 'active:sourdaw-author', lane]);
                const head = git(['rev-parse', 'HEAD'], lane);
                expect(git(['rev-parse', 'main'])).not.toBe(head);
                const resolvedLane = realpathSync(lane);
                const refs = shellPort(fixtureGitShell(repository), repository);
                const port: LaneStrandPort = {
                    fetch: () => undefined,
                    repository: () => 'jcosta33/sourdaw',
                    currentDirectory: () => repository,
                    worktrees: () => parseWorktrees(git(['worktree', 'list', '--porcelain', '-z'])),
                    active: () => false,
                    processAlive: () => true,
                    dirty: (path) => git(['status', '--porcelain=v1', '--untracked-files=all'], path) !== '',
                    ignored: () => [],
                    operation: () => undefined,
                    remoteHead: () => undefined,
                    pullRequests: () => [pullRequest({ headRefOid: head, state: 'CLOSED', mergedAt: null })],
                    comments: () => [],
                    stateEvents: () => [],
                    replacement: (number) => ({
                        number,
                        state: 'MERGED',
                        baseRefName: 'main',
                        mergedAt: '2026-08-20T00:00:00Z',
                    }),
                    lock: (path) => {
                        git(['worktree', 'lock', '--reason', 'test', path]);
                    },
                    unlock: (path) => {
                        git(['worktree', 'unlock', path]);
                    },
                    remove: (path) => {
                        git(['worktree', 'remove', path]);
                    },
                    readRef: refs.readRef,
                    createRef: refs.createRef,
                    readReceipt: () => undefined,
                    writeReceipt: (laneName, body) => {
                        const directory = join(repository, STRAND_RECEIPTS_DIR);
                        mkdirSync(directory, { recursive: true });
                        writeFileSync(join(directory, `${laneName}.json`), body);
                    },
                    deleteBranch: (branch) => {
                        git(['branch', '-D', branch]);
                    },
                    clearGuardFailure: (laneName) => clearGuardFailureReceipt(repository, laneName),
                    log: () => undefined,
                };

                if (!detached) {
                    expect(
                        () => removeLane(resolvedLane, port),
                        'the strict gate must keep refusing this lane'
                    ).toThrow(/closed without a supersession receipt/);
                }

                strandLane(resolvedLane, 'branch was force-pushed after close; ownership unproven', port);

                expect(existsSync(lane)).toBe(false);
                expect(git(['branch', '--list', 'feat/work'])).toBe('');
                const receiptPath = join(repository, STRAND_RECEIPTS_DIR, 'feature.json');
                expect(existsSync(receiptPath)).toBe(true);
                const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
                    head: string;
                    branch: string | null;
                    ref: string;
                };
                expect(receipt.head).toBe(head);
                expect(receipt.branch).toBe(detached ? null : 'feat/work');
                expect(receipt.ref).toBe('refs/sourdaw/strands/feature');
                // A bare SHA resolves even when unreachable; only a ref keeps it from `git gc`.
                expect(git(['rev-parse', '--verify', receipt.ref])).toBe(head);
                expect(git(['for-each-ref', '--contains', head, '--format=%(refname)'])).toBe(receipt.ref);
                git(['reflog', 'expire', '--expire=now', '--all']);
                git(['gc', '--prune=now', '--quiet']);
                expect(git(['cat-file', '-t', head])).toBe('commit');
                git(['branch', 'revived', receipt.ref]);
                expect(git(['rev-parse', 'refs/heads/revived'])).toBe(head);
            });
        }
    );
});

describe('lane path resolution', () => {
    it('resolves a missing relative lane path to its canonical destination under the primary root', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-target-'));
        try {
            mkdirSync(join(repository, '.agents/worktrees'), { recursive: true });
            expect(resolveLaneTarget('.agents/worktrees/gone', repository)).toBe(
                join(realpathSync(join(repository, '.agents/worktrees')), 'gone')
            );
        } finally {
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('resolves relative lane paths from the primary root', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-target-'));
        try {
            const lane = join(repository, '.agents/worktrees/feature');
            mkdirSync(lane, { recursive: true });
            expect(resolveLaneTarget('.agents/worktrees/feature', repository)).toBe(realpathSync(lane));
        } finally {
            rmSync(repository, { recursive: true, force: true });
        }
    });
});

describe('worktree parser', () => {
    it('preserves locked, detached, and branch state from porcelain output', () => {
        const value = [
            'worktree /repo\0HEAD root\0branch refs/heads/main',
            'worktree /repo/.agents/worktrees/feature\0HEAD head\0detached\0locked shared',
        ].join('\0\0');

        expect(parseWorktrees(`${value}\0\0`)).toEqual([
            worktree({ path: root, head: 'root', branch: 'main' }),
            worktree({ branch: undefined, detached: true, locked: true, lockReason: 'shared' }),
        ]);
    });
});

describe('lane-removal fetch race', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const c = 'c'.repeat(40);
    const failure = new Error('git failed with exit 1');

    function fetchPort(input: { fetchFails: boolean; remote?: string; local?: string }) {
        const captured: string[][] = [];
        const port = shellPort({
            capture: (_command, args) => {
                captured.push(args);
                if (args[0] === 'ls-remote') {
                    return input.remote ?? '';
                }
                if (args[0] === 'for-each-ref') {
                    return input.local ?? '';
                }
                throw new Error(`unexpected capture: ${args.join(' ')}`);
            },
            run: (_command, args) => {
                if (args.join(' ') !== 'fetch --prune --no-tags origin') {
                    throw new Error(`unexpected run: ${args.join(' ')}`);
                }
                if (input.fetchFails) {
                    throw failure;
                }
            },
        });
        return { port, captured };
    }

    const remote = `${a}\trefs/heads/main\n${b}\trefs/heads/feature`;

    it('accepts a failed fetch whose tracking refs already mirror the remote heads', () => {
        const { port } = fetchPort({
            fetchFails: true,
            remote,
            local: `${a} refs/remotes/origin/main\n${b} refs/remotes/origin/feature`,
        });
        expect(() => port.fetch()).not.toThrow();
    });

    it('ignores the origin/HEAD symref when comparing', () => {
        const { port } = fetchPort({
            fetchFails: true,
            remote,
            local: `${a} refs/remotes/origin/HEAD\n${a} refs/remotes/origin/main\n${b} refs/remotes/origin/feature`,
        });
        expect(() => port.fetch()).not.toThrow();
    });

    it('rethrows when a remote head is newer than its tracking ref', () => {
        const { port } = fetchPort({
            fetchFails: true,
            remote,
            local: `${c} refs/remotes/origin/main\n${b} refs/remotes/origin/feature`,
        });
        expect(() => port.fetch()).toThrow(failure);
    });

    it('accepts a local tracking ref left by a concurrent remote branch deletion when main and shared refs match', () => {
        const { port } = fetchPort({
            fetchFails: true,
            remote,
            local: `${a} refs/remotes/origin/main\n${b} refs/remotes/origin/feature\n${c} refs/remotes/origin/gone`,
        });
        expect(() => port.fetch()).not.toThrow();
    });

    it(
        'fetches origin without auto-following an annotated tag on the remote commit',
        { timeout: realGitCaseTimeout(18) },
        () => {
            withTempDirectory('sourdaw-remove-no-tags-', (fixtureRootRaw) => {
                const fixtureRoot = realpathSync(fixtureRootRaw);
                const remote = join(fixtureRoot, 'remote.git');
                const writer = join(fixtureRoot, 'writer');
                const local = join(fixtureRoot, 'local');
                const env: NodeJS.ProcessEnv = {
                    ...githubAuthorizationGitEnv(),
                    GIT_TRACE2_EVENT: '0',
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'Fixture',
                    GIT_AUTHOR_EMAIL: 'fixture@example.test',
                    GIT_COMMITTER_NAME: 'Fixture',
                    GIT_COMMITTER_EMAIL: 'fixture@example.test',
                };
                const gitAt = (cwd: string, args: string[]) => runFixtureGit(args, { cwd, env });
                const expectTagAbsent = (tagSha: string) => {
                    const result = spawnSync('git', ['cat-file', '-e', tagSha], {
                        cwd: local,
                        env,
                        encoding: 'utf8',
                        timeout: FIXTURE_GIT_CHILD_TIMEOUT_MS,
                    });
                    expect(result.error).toBeUndefined();
                    expect(result.status).not.toBe(0);
                };
                gitAt(fixtureRoot, ['init', '--bare', remote]);
                gitAt(fixtureRoot, ['clone', remote, writer]);
                gitAt(writer, ['checkout', '-b', 'main']);
                writeFileSync(join(writer, 'base.txt'), 'base\n');
                gitAt(writer, ['add', 'base.txt']);
                gitAt(writer, ['commit', '-m', 'chore: base']);
                gitAt(writer, ['push', '-u', 'origin', 'main']);
                gitAt(fixtureRoot, ['clone', remote, local]);

                writeFileSync(join(writer, 'next.txt'), 'next\n');
                gitAt(writer, ['add', 'next.txt']);
                gitAt(writer, ['commit', '-m', 'chore: next']);
                const nextMain = gitAt(writer, ['rev-parse', 'HEAD']);
                gitAt(writer, ['tag', '-a', 'v-next', '-m', 'annotated next']);
                const tagSha = gitAt(writer, ['rev-parse', 'refs/tags/v-next']);
                gitAt(writer, ['push', 'origin', 'main', 'refs/tags/v-next']);
                expectTagAbsent(tagSha);

                const port = shellPort(fixtureGitShell(local, env), local);
                port.fetch();

                expect(gitAt(local, ['rev-parse', 'refs/remotes/origin/main'])).toBe(nextMain);
                expect(gitAt(local, ['for-each-ref', 'refs/tags'])).toBe('');
                expectTagAbsent(tagSha);
            });
        }
    );

    it('accepts a remote branch missing locally from a concurrent push when main and shared refs match', () => {
        const { port } = fetchPort({ fetchFails: true, remote, local: `${a} refs/remotes/origin/main` });
        expect(() => port.fetch()).not.toThrow();
    });

    it('rethrows when a shared branch tracking ref disagrees with its remote head', () => {
        const { port } = fetchPort({
            fetchFails: true,
            remote,
            local: `${a} refs/remotes/origin/main\n${c} refs/remotes/origin/feature`,
        });
        expect(() => port.fetch()).toThrow(failure);
    });

    it('rethrows when local origin/main is missing after a failed fetch', () => {
        const { port } = fetchPort({
            fetchFails: true,
            remote,
            local: `${b} refs/remotes/origin/feature`,
        });
        expect(() => port.fetch()).toThrow(failure);
    });

    it('reads no refs when the fetch succeeds', () => {
        const { port, captured } = fetchPort({ fetchFails: false });
        port.fetch();
        expect(captured).toEqual([]);
    });
});

describe('lane-removal shell boundary', () => {
    it.each(['ps', 'lsof'])('identifies successful %s diagnostics without relaying stderr', (command) => {
        const program = `
            import cp from 'node:child_process';
            import {syncBuiltinESMExports} from 'node:module';
            let diagnostic = true;
            cp.spawnSync = () => {
                let stderr = '';
                if (diagnostic) stderr = 'private-path pid-data';
                return {pid:process.pid,stdout:'catalog',stderr,status:0,signal:null};
            };
            syncBuiltinESMExports();
            const {capture} = await import(${JSON.stringify(resolve('scripts/removeLane.ts'))});
            let message;
            try { capture(${JSON.stringify(command)}, []); } catch (error) { message = error.message; }
            diagnostic = false;
            console.log(JSON.stringify({message,control:capture(${JSON.stringify(command)}, [])}));
        `;
        const observed = JSON.parse(
            execFileSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
        );
        expect(observed.message).toBe(
            `open-file inspection was incomplete: ${command} emitted diagnostics; preserve the lane until inspection completes without diagnostics`
        );
        expect(observed.message).not.toContain('private-path');
        expect(observed.message).not.toContain('pid-data');
        expect(observed.control).toBe('catalog');
    });

    it.skipIf(process.platform !== 'darwin')(
        'admits an unmatched lsof process selection only when the caller allows it',
        () => {
            const gone = spawnSync(process.execPath, ['-e', '']).pid;
            const selection = ['-nP', '-a', '-p', `${process.pid},${gone}`, '-F0pftn'];
            const output = capture('lsof', selection, { preserveStdout: true, unmatchedProcesses: 'allowed' });
            expect(output.startsWith(`p${process.pid}\0\n`)).toBe(true);
            expect(output).not.toContain(`p${gone}\0`);
            expect(() => capture('lsof', selection, { preserveStdout: true })).toThrow('lsof failed with exit 1');
            expect(() =>
                capture('lsof', ['-nP', '-a', '-p', 'unknown', '-F0pftn'], { unmatchedProcesses: 'allowed' })
            ).toThrow(/^lsof: illegal process ID: unknown/);
            expect(() => capture('ps', ['-p', String(gone)], { unmatchedProcesses: 'allowed' })).toThrow(
                'unmatched process selection requires lsof inspection'
            );
        }
    );
    it('recognizes an active lsof cwd through an alias', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-active-alias-'));
        const aliasParent = mkdtempSync(join(tmpdir(), 'sourdaw-lane-active-alias-link-'));
        const alias = join(aliasParent, 'repository');
        const lane = join(repository, '.agents/worktrees/feature');
        try {
            mkdirSync(lane, { recursive: true });
            symlinkSync(repository, alias, 'dir');
            const port = shellPort({
                capture: (command, args) => {
                    if (command === 'ps') {
                        return args[1]?.includes('lstart=')
                            ? `${process.pid} ${process.getuid?.()} S Sat Jan  1 00:00:00 2000`
                            : `${process.pid} ${process.getuid?.()} S`;
                    }
                    if (command !== 'lsof') {
                        throw new Error(`unexpected capture: ${command}`);
                    }
                    return `p${process.pid}\0\nfcwd\0tDIR\0n${join(alias, '.agents/worktrees/feature')}\0\n`;
                },
                run: () => undefined,
            });

            expect(port.active(realpathSync(lane))).toBe(true);
        } finally {
            rmSync(aliasParent, { recursive: true, force: true });
            rmSync(repository, { recursive: true, force: true });
        }
    });

    it('refuses a strand ref read that matches more than one ref', () => {
        const port = shellPort({
            capture: (_command, args) => {
                if (args[0] === 'for-each-ref') {
                    return `${'a'.repeat(40)}\n${'b'.repeat(40)}`;
                }
                throw new Error(`unexpected capture: ${args.join(' ')}`);
            },
            run: () => undefined,
        });

        expect(() => port.readRef('refs/sourdaw/strands/feature')).toThrow(
            'strand ref refs/sourdaw/strands/feature does not name one ref'
        );
    });

    /**
     * gh answers the checkout query from git config any lane can write, where
     * `remote.<name>.gh-resolved` overrides the remote URL; ownership proven in another repository
     * would let removal delete a lane whose work never reached main.
     */
    it('refuses ownership reads when the checkout query names another repository', () => {
        const ghCalls: string[][] = [];
        const shell: ShellRunner = {
            capture: (command, args) => {
                if (command === 'gh') {
                    ghCalls.push(args);
                }
                if (args.includes('nameWithOwner')) {
                    return 'cli/cli';
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: () => undefined,
        };
        const port = shellPort(shell);

        expect(() => port.pullRequests('feat/work')).toThrow(
            'refusing to operate on cli/cli; expected jcosta33/sourdaw'
        );
        expect(() => port.repository()).toThrow('refusing to operate on cli/cli; expected jcosta33/sourdaw');
        expect(ghCalls.every((args) => args.includes('nameWithOwner'))).toBe(true);
    });

    it('paginates exact-repository ownership and uses native lock and removal commands', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const runs: Array<{ command: string; args: string[] }> = [];
        const shell: ShellRunner = {
            capture: (command, args) => {
                captures.push({ command, args });
                if (command === 'ps') {
                    return args[1]?.includes('lstart=')
                        ? `${process.pid} ${process.getuid?.()} S Sat Jan  1 00:00:00 2000`
                        : `${process.pid} ${process.getuid?.()} S`;
                }
                if (command === 'lsof') {
                    return `p${process.pid}\0\nfcwd\0tDIR\0n${target}\0\n`;
                }
                if (args.includes('nameWithOwner')) {
                    return 'jcosta33/sourdaw';
                }
                if (args.includes('--slurp')) {
                    return JSON.stringify([
                        [
                            {
                                number: 42,
                                state: 'closed',
                                draft: false,
                                head: {
                                    ref: 'feat/work',
                                    sha: 'head',
                                    repo: { full_name: 'jcosta33/sourdaw' },
                                },
                                base: { ref: 'main' },
                                merged_at: '2026-08-12T00:00:00Z',
                            },
                        ],
                    ]);
                }
                if (args[0] === 'for-each-ref') {
                    return '';
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: (command, args) => runs.push({ command, args }),
        };
        const port = shellPort(shell);

        expect(port.pullRequests('feat/work')).toEqual([pullRequest()]);
        expect(port.remoteHead('feat/work')).toBeUndefined();
        expect(port.active(target)).toBe(true);
        port.lock(target);
        port.unlock(target);
        port.remove(target);

        expect(
            captures.some(
                (entry) => entry.command === 'gh' && entry.args.includes('--paginate') && entry.args.includes('--slurp')
            )
        ).toBe(true);
        expect(runs.map((entry) => entry.args.slice(0, 2))).toEqual([
            ['worktree', 'lock'],
            ['worktree', 'unlock'],
            ['worktree', 'remove'],
        ]);
        expect(runs.at(-1)).toEqual({ command: 'git', args: ['worktree', 'remove', target] });
    });

    it('reads the supersession receipt and the replacement from paginated GitHub state', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const shell: ShellRunner = {
            capture: (command, args) => {
                captures.push({ command, args });
                if (args.includes('nameWithOwner')) {
                    return 'jcosta33/sourdaw';
                }
                if (args.includes('repos/jcosta33/sourdaw/issues/42/comments?per_page=100')) {
                    return JSON.stringify([
                        [
                            {
                                body: 'Superseded by #99.',
                                created_at: '2026-08-15T00:00:00Z',
                                user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
                            },
                        ],
                        [{ body: 'drive by', user: null }],
                    ]);
                }
                if (args.includes('repos/jcosta33/sourdaw/issues/42/events?per_page=100')) {
                    return JSON.stringify([
                        [
                            {
                                event: 'closed',
                                created_at: '2026-08-14T00:00:00Z',
                                actor: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
                            },
                            { event: 'reopened', created_at: '2026-08-16T00:00:00Z', actor: null },
                        ],
                        [{ event: 'reopened', created_at: 7 }, { event: 'head_ref_force_pushed' }],
                    ]);
                }
                if (args.includes('repos/jcosta33/sourdaw/pulls/99')) {
                    return JSON.stringify({
                        number: 99,
                        state: 'closed',
                        base: { ref: 'main' },
                        merged_at: '2026-08-20T00:00:00Z',
                    });
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: () => undefined,
        };
        const port = shellPort(shell);

        expect(port.comments(42)).toEqual([
            {
                body: 'Superseded by #99.',
                authorNodeId: AUTHOR_BOT_NODE_ID,
                authorLogin: 'renamed-author[bot]',
                authorType: 'Bot',
                createdAt: '2026-08-15T00:00:00Z',
            },
            { body: 'drive by', authorNodeId: null, authorLogin: null, authorType: null, createdAt: null },
        ]);
        // Every page counts, and a state event whose time is not a string surfaces as null.
        expect(port.stateEvents(42)).toEqual([
            {
                event: 'closed',
                createdAt: '2026-08-14T00:00:00Z',
                actorNodeId: AUTHOR_BOT_NODE_ID,
                actorLogin: 'renamed-author[bot]',
                actorType: 'Bot',
            },
            {
                event: 'reopened',
                createdAt: '2026-08-16T00:00:00Z',
                actorNodeId: null,
                actorLogin: null,
                actorType: null,
            },
            {
                event: 'reopened',
                createdAt: null,
                actorNodeId: null,
                actorLogin: null,
                actorType: null,
            },
        ]);
        expect(
            captures.find((entry) => entry.args.includes('repos/jcosta33/sourdaw/issues/42/events?per_page=100'))?.args
        ).toEqual(['api', '--paginate', '--slurp', 'repos/jcosta33/sourdaw/issues/42/events?per_page=100']);
        // GitHub reports a merged pull request as `closed`; only `merged_at` says it landed.
        expect(port.replacement(99)).toEqual({
            number: 99,
            state: 'MERGED',
            baseRefName: 'main',
            mergedAt: '2026-08-20T00:00:00Z',
        });
        expect(
            captures.some(
                (entry) => entry.command === 'gh' && entry.args.includes('--paginate') && entry.args.includes('--slurp')
            )
        ).toBe(true);
    });

    it.each([
        {
            name: 'invalid calendar timestamp',
            state: 'closed',
            merged_at: '2026-02-30T00:00:00Z',
            base: { ref: 'main' },
            expectedState: 'CLOSED',
            expectedBase: 'main',
        },
        {
            name: 'explicit MERGED missing timestamp',
            state: 'MERGED',
            merged_at: undefined,
            base: { ref: 'main' },
            expectedState: 'UNKNOWN',
            expectedBase: 'main',
        },
        {
            name: 'missing timestamp',
            state: 'closed',
            merged_at: undefined,
            base: { ref: 'main' },
            expectedState: 'CLOSED',
            expectedBase: 'main',
        },
        {
            name: 'blank timestamp',
            state: 'closed',
            merged_at: ' ',
            base: { ref: 'main' },
            expectedState: 'CLOSED',
            expectedBase: 'main',
        },
        {
            name: 'invalid timestamp',
            state: 'closed',
            merged_at: 'invalid',
            base: { ref: 'main' },
            expectedState: 'CLOSED',
            expectedBase: 'main',
        },
        {
            name: 'missing state',
            state: undefined,
            merged_at: '2026-08-20T00:00:00Z',
            base: { ref: 'main' },
            expectedState: 'UNKNOWN',
            expectedBase: 'main',
        },
        {
            name: 'open despite timestamp',
            state: 'open',
            merged_at: '2026-08-20T00:00:00Z',
            base: { ref: 'main' },
            expectedState: 'OPEN',
            expectedBase: 'main',
        },
        {
            name: 'missing base',
            state: 'closed',
            merged_at: '2026-08-20T00:00:00Z',
            base: undefined,
            expectedState: 'MERGED',
            expectedBase: null,
        },
        {
            name: 'non-main base',
            state: 'closed',
            merged_at: '2026-08-20T00:00:00Z',
            base: { ref: 'feature/still-open' },
            expectedState: 'MERGED',
            expectedBase: 'feature/still-open',
        },
        {
            name: 'valid main merge',
            state: 'closed',
            merged_at: '2026-08-20T00:00:00Z',
            base: { ref: 'main' },
            expectedState: 'MERGED',
            expectedBase: 'main',
        },
    ])('preserves explicit completion proof through every REST reader: $name', (input) => {
        const raw = {
            number: 42,
            state: input.state,
            merged_at: input.merged_at,
            base: input.base,
            draft: false,
            head: { ref: 'feat/work', sha: 'head', repo: { full_name: 'jcosta33/sourdaw' } },
        };
        const port = shellPort({
            capture: (_command, args) => {
                if (args.includes('nameWithOwner')) {
                    return 'jcosta33/sourdaw';
                }
                return JSON.stringify(args.includes('--slurp') ? [[raw]] : raw);
            },
            run: () => {},
        });
        const records = [port.pullRequests('feat/work')[0], port.commitPullRequests?.('head')[0], port.replacement(42)];
        for (const record of records) {
            expect(record).toMatchObject({ state: input.expectedState, baseRefName: input.expectedBase });
            if (input.name.includes('timestamp') && input.name !== 'open despite timestamp') {
                expect(record?.mergedAt).toBeNull();
            }
        }
    });

    it('queries commit pull requests and handles SHA not found', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        let shouldFail = false;
        const shell: ShellRunner = {
            capture: (command, args) => {
                captures.push({ command, args });
                if (args.includes('nameWithOwner')) {
                    return 'jcosta33/sourdaw';
                }
                if (shouldFail) {
                    throw new Error('gh: No commit found for SHA: missing (HTTP 422)');
                }
                if (args.includes('--slurp')) {
                    return JSON.stringify([
                        [
                            {
                                number: 1976,
                                state: 'closed',
                                draft: false,
                                head: {
                                    ref: 'feat/1976',
                                    sha: 'head-sha',
                                    repo: { full_name: 'jcosta33/sourdaw' },
                                },
                                base: { ref: 'main' },
                                merged_at: '2026-08-12T00:00:00Z',
                            },
                        ],
                    ]);
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: () => undefined,
        };
        const port = shellPort(shell);

        expect(port.commitPullRequests?.('head-sha')).toEqual([
            pullRequest({
                number: 1976,
                state: 'MERGED',
                headRefName: 'feat/1976',
                headRefOid: 'head-sha',
                mergedAt: '2026-08-12T00:00:00Z',
            }),
        ]);

        shouldFail = true;
        expect(port.commitPullRequests?.('missing')).toEqual([]);
    });

    it(
        'preserves ignored data and removes disposable output in a real worktree',
        { timeout: realGitCaseTimeout(27) },
        () => {
            withTempDirectory('sourdaw-lane-remove-', (repository) => {
                const lane = join(repository, '.agents/worktrees/feature');
                const git = (args: string[], cwd = repository) => runFixtureGit(args, { cwd });
                git(['init', '-b', 'main']);
                writeFileSync(join(repository, '.gitignore'), 'node_modules/\n.env\nelectron/out/\nrelease/desktop/\n');
                writeFileSync(join(repository, 'tracked.txt'), 'fixture\n');
                // A tracked sibling inside each ignored directory's parent, matching production
                // (electron/ holds tracked shell code; release/ holds the tracked inventory), so
                // `git ls-files --directory` cannot collapse the listing above `electron/out/` and
                // `release/desktop/` themselves.
                mkdirSync(join(repository, 'electron'), { recursive: true });
                writeFileSync(join(repository, 'electron/main.ts'), 'fixture\n');
                mkdirSync(join(repository, 'release'), { recursive: true });
                writeFileSync(join(repository, 'release/open-source-inventory.json'), '{}\n');
                git(['add', '.']);
                git(['commit', '-m', 'fixture']);
                mkdirSync(join(repository, '.agents/worktrees'), { recursive: true });
                git(['worktree', 'add', lane, '-b', 'feat/work']);
                const head = git(['rev-parse', 'HEAD'], lane);
                const resolvedLane = realpathSync(lane);
                const port: LaneRemovalPort = {
                    fetch: () => undefined,
                    repository: () => 'jcosta33/sourdaw',
                    currentDirectory: () => repository,
                    worktrees: () => parseWorktrees(git(['worktree', 'list', '--porcelain', '-z'])),
                    active: () => false,
                    processAlive: () => true,
                    dirty: (path) => git(['status', '--porcelain=v1', '--untracked-files=all'], path) !== '',
                    ignored: (path) =>
                        git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], path)
                            .split('\n')
                            .filter((candidate) => candidate !== ''),
                    operation: () => undefined,
                    remoteHead: () => undefined,
                    pullRequests: () => [pullRequest({ headRefOid: head })],
                    comments: () => [],
                    stateEvents: () => [],
                    replacement: (number) => ({
                        number,
                        state: 'MERGED',
                        baseRefName: 'main',
                        mergedAt: '2026-08-20T00:00:00Z',
                    }),
                    lock: (path) => {
                        git(['worktree', 'lock', '--reason', 'test', path]);
                    },
                    unlock: (path) => {
                        git(['worktree', 'unlock', path]);
                    },
                    remove: (path) => {
                        git(['worktree', 'remove', path]);
                    },
                    clearGuardFailure: (laneName) => clearGuardFailureReceipt(repository, laneName),
                };

                writeFileSync(join(lane, '.env'), 'SECRET=keep\n');
                expect(() => removeLane(resolvedLane, port)).toThrow(/ignored data: .env/);
                expect(existsSync(lane)).toBe(true);

                rmSync(join(lane, '.env'));
                mkdirSync(join(lane, 'node_modules'), { recursive: true });
                writeFileSync(join(lane, 'node_modules/cache'), 'generated\n');
                mkdirSync(join(lane, 'electron/out'), { recursive: true });
                writeFileSync(join(lane, 'electron/out/main.js'), 'generated\n');
                mkdirSync(join(lane, 'release/desktop/mac-arm64'), { recursive: true });
                writeFileSync(join(lane, 'release/desktop/mac-arm64/app'), 'generated\n');
                removeLane(resolvedLane, port);
                expect(existsSync(lane)).toBe(false);
            });
        }
    );

    describe('guard failure receipt cleanup', () => {
        it('clears guard failure receipt when removing a lane', () => {
            const repo = mkdtempSync(join(tmpdir(), 'sourdaw-remove-guard-'));
            const laneName = 'feature';
            const targetPath = join(repo, '.agents', 'worktrees', laneName);
            mkdirSync(targetPath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: 'feat/work',
                headSha: '1111111111111111111111111111111111111111',
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'test.spec.ts'],
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 500,
            };
            writeGuardFailureReceipt(repo, receipt);
            const receiptFile = guardFailureReceiptPath(repo, laneName);
            expect(existsSync(receiptFile)).toBe(true);

            const { port, calls } = fakePort({
                root: repo,
                lane: worktree({ path: targetPath }),
            });

            try {
                removeLane(targetPath, port);
                expect(calls).toContain(`remove:${targetPath}`);
                expect(calls).toContain('clearGuardFailure:feature');
                expect(existsSync(receiptFile)).toBe(false);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it('clears guard failure receipt when stranding a lane', () => {
            const repo = mkdtempSync(join(tmpdir(), 'sourdaw-strand-guard-'));
            const laneName = 'feature';
            const targetPath = join(repo, '.agents', 'worktrees', laneName);
            mkdirSync(targetPath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: 'feat/work',
                headSha: '1111111111111111111111111111111111111111',
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'timeout',
                command: 'pnpm',
                args: ['test:run', 'test.spec.ts'],
                profile: 'focused',
                peakRssBytes: 2 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 600_000,
            };
            writeGuardFailureReceipt(repo, receipt);
            const receiptFile = guardFailureReceiptPath(repo, laneName);
            expect(existsSync(receiptFile)).toBe(true);

            const strand = fakeStrandPort({
                root: repo,
                lane: worktree({ path: targetPath, head: '1111111111111111111111111111111111111111' }),
            });

            try {
                strandLane(targetPath, 'abandoned due to architectural pivot', strand.port);
                expect(strand.calls).toContain(`remove:${targetPath}`);
                expect(strand.calls).toContain('clearGuardFailure:feature');
                expect(existsSync(receiptFile)).toBe(false);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });
    });
});

describe('a registered lane whose folder is gone', () => {
    const LANE = 'feature';
    const BRANCH = 'feat/work';
    const STAGED_FILE = 'retained-staged.txt';
    const STAGED_CONTENT = 'staged material absent from the committed lane tip\n';

    type MissingLane = {
        repository: string;
        lane: string;
        head: string;
        sibling: string;
        git: (args: string[], cwd?: string) => string;
        port: (input?: { pullRequests?: PullRequest[]; comments?: IssueComment[] }) => LaneStrandPort;
    };

    function realGitShell(repository: string): ShellRunner {
        return fixtureGitShell(repository);
    }

    function withMissingLane(
        fn: (context: MissingLane) => void,
        {
            relativeLane = `.agents/worktrees/${LANE}`,
            withSibling = false,
            stagedAddition = false,
            stagedFile = STAGED_FILE,
        } = {}
    ) {
        withGitFixture(({ repository, git }) => {
            const sibling = join(repository, 'elsewhere', LANE);
            if (withSibling) {
                mkdirSync(join(sibling, '..'), { recursive: true });
                git(['worktree', 'add', sibling, '-b', 'other/work']);
            }
            const lane = join(repository, relativeLane);
            mkdirSync(join(lane, '..'), { recursive: true });
            git(['worktree', 'add', lane, '-b', BRANCH]);
            writeFileSync(join(lane, 'work.txt'), 'work\n');
            git(['add', 'work.txt'], lane);
            git(['commit', '-m', 'lane work'], lane);
            const head = git(['rev-parse', 'HEAD'], lane);
            if (stagedAddition) {
                writeFileSync(join(lane, stagedFile), STAGED_CONTENT);
                git(['add', stagedFile], lane);
            }
            git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
            rmSync(lane, { recursive: true });
            const port = (input: { pullRequests?: PullRequest[]; comments?: IssueComment[] } = {}): LaneStrandPort => ({
                ...shellPort(realGitShell(repository), repository),
                fetch: () => undefined,
                repository: () => 'jcosta33/sourdaw',
                active: () => false,
                remoteHead: () => undefined,
                pullRequests: () => input.pullRequests ?? [pullRequest({ headRefOid: head })],
                commitPullRequests: () => input.pullRequests ?? [pullRequest({ headRefOid: head })],
                comments: () => input.comments ?? [],
                stateEvents: () => [stateEvent('closed')],
                replacement: (number) => ({
                    number,
                    state: 'MERGED',
                    baseRefName: 'main',
                    mergedAt: '2026-08-20T00:00:00Z',
                }),
                log: () => undefined,
            });
            fn({ repository, lane, head, sibling, git, port });
        });
    }

    function runCommand(command: string, target: string, port: MissingLane['port']) {
        if (command === 'remove') {
            removeLane(target, port());
            return;
        }
        strandLane(target, 'abandoned', port({ pullRequests: [] }));
    }

    function registration(git: MissingLane['git'], lane: string): string | undefined {
        const entries = git(['worktree', 'list', '--porcelain']).split('\n\n');
        return entries.find((entry) => entry.includes(`worktree ${realpathSync(join(lane, '..'))}/${LANE}`));
    }

    function expectStillRegisteredAndLocked(git: MissingLane['git'], lane: string) {
        expect(registration(git, lane)).toContain(`locked ${AUTHOR_LOCK_REASON}`);
    }

    it.each([
        ['remove', STAGED_FILE],
        ['strand', STAGED_FILE],
        ['remove', '   '],
        ['strand', '   '],
    ])(
        '%s preserves staged content retained in the missing lane index for %j',
        { timeout: realGitCaseTimeout(85) },
        (command, stagedFile) => {
            withMissingLane(
                ({ repository, lane, head, git, port }) => {
                    const administration = join(repository, '.git/worktrees', LANE);
                    const indexPath = join(administration, 'index');
                    const indexBefore = readFileSync(indexPath);
                    const staged = (args: string[]) => git([`--git-dir=${administration}`, ...args]);

                    expect(existsSync(lane)).toBe(false);
                    expect(staged(['diff', '--cached', '--name-status', '-z', head])).toBe(`A\0${stagedFile}\0`);
                    expect(staged(['show', `:${stagedFile}`])).toBe(STAGED_CONTENT.trimEnd());
                    expect(git(['ls-tree', '--name-only', head, '--', stagedFile])).toBe('');
                    expectStillRegisteredAndLocked(git, lane);

                    expect(() => runCommand(command, resolveLaneTarget(lane, repository), port)).toThrow(
                        'worktree is dirty'
                    );

                    expect(readFileSync(indexPath)).toEqual(indexBefore);
                    expect(staged(['show', `:${stagedFile}`])).toBe(STAGED_CONTENT.trimEnd());
                    expectStillRegisteredAndLocked(git, lane);
                    expect(git(['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
                    expect(git(['for-each-ref', 'refs/sourdaw/strands'])).toBe('');
                    expect(existsSync(join(repository, '.agents/lane-strands', `${LANE}.json`))).toBe(false);
                },
                { stagedAddition: true, stagedFile }
            );
        }
    );

    it.each(['remove', 'strand'])(
        '%s refuses a missing retained index without changing the registered lane',
        { timeout: realGitCaseTimeout(80) },
        (command) => {
            withMissingLane(({ repository, lane, head, git, port }) => {
                const indexPath = join(repository, '.git/worktrees', LANE, 'index');
                rmSync(indexPath);

                expect(existsSync(lane)).toBe(false);
                expect(existsSync(indexPath)).toBe(false);
                expectStillRegisteredAndLocked(git, lane);

                expect(() => runCommand(command, resolveLaneTarget(lane, repository), port)).toThrow(
                    /cannot prove.*index/i
                );

                expect(existsSync(indexPath)).toBe(false);
                expectStillRegisteredAndLocked(git, lane);
                expect(git(['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
                expect(git(['for-each-ref', 'refs/sourdaw/strands'])).toBe('');
                expect(existsSync(join(repository, '.agents/lane-strands', `${LANE}.json`))).toBe(false);
            });
        }
    );

    it(
        'refuses a redirected clean index while retaining the actual staged index',
        { timeout: realGitCaseTimeout(18) },
        () => {
            withMissingLane(
                ({ repository, lane, head, git }) => {
                    const indexPath = join(repository, '.git/worktrees', LANE, 'index');
                    const indexBefore = readFileSync(indexPath);
                    const redirectedIndex = join(repository, 'decoy-index');
                    const env = fixtureGitEnv({ GIT_INDEX_FILE: redirectedIndex });
                    const shell = fixtureGitShell(repository, env);
                    const administration = join(repository, '.git/worktrees', LANE);
                    shell.run('git', ['--git-dir', administration, 'read-tree', head]);

                    const cachedDiff = ['diff', '--cached', '--name-only', '-z', head];
                    const decoyChanges = shell.capture('git', ['--git-dir', administration, ...cachedDiff]);
                    expect(decoyChanges).toBe('');

                    const port = shellPort(shell, repository);

                    expect(() => port.dirty(lane, head)).toThrow(/cannot prove.*index.*path differs/i);

                    expect(readFileSync(indexPath)).toEqual(indexBefore);
                    expectStillRegisteredAndLocked(git, lane);
                    expect(git(['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
                },
                { stagedAddition: true }
            );
        }
    );

    it('rechecks an absent lane index after strand unlock', { timeout: realGitCaseTimeout(85) }, () => {
        withMissingLane(({ repository, lane, head, git, port }) => {
            const native = port({ pullRequests: [] });
            const administration = join(repository, '.git/worktrees', LANE);
            const blob = git(['rev-parse', `${head}:tracked.txt`]);
            let stagedIndex: Buffer | undefined;

            expect(() =>
                strandLane(lane, 'abandoned', {
                    ...native,
                    unlock: (target) => {
                        native.unlock(target);
                        git([
                            '--git-dir',
                            administration,
                            'update-index',
                            '--add',
                            '--cacheinfo',
                            `100644,${blob},late-staged.txt`,
                        ]);
                        stagedIndex = readFileSync(join(administration, 'index'));
                    },
                })
            ).toThrow('worktree changed during removal');

            expect(stagedIndex).toBeDefined();
            expect(readFileSync(join(administration, 'index'))).toEqual(stagedIndex);
            expectStillRegisteredAndLocked(git, lane);
            expect(git(['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
            expect(git(['rev-parse', `refs/sourdaw/strands/${LANE}`])).toBe(head);
        });
    });

    it('removes a merged lane, keeping its branch', { timeout: realGitCaseTimeout(90) }, () => {
        withMissingLane(({ repository, lane, head, git, port }) => {
            removeLane(resolveLaneTarget('.agents/worktrees/feature', repository), port());

            expect(registration(git, lane)).toBeUndefined();
            expect(git(['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        });
    });

    it('removes a superseded lane, keeping its branch', { timeout: realGitCaseTimeout(90) }, () => {
        withMissingLane(({ repository, lane, head, git, port }) => {
            removeLane(
                resolveLaneTarget(lane, repository),
                port({
                    pullRequests: [supersededPullRequest({ headRefOid: head })],
                    comments: [supersessionReceipt()],
                })
            );

            expect(registration(git, lane)).toBeUndefined();
            expect(git(['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        });
    });

    it(
        'strands an unpublished lane, pinning the tip and writing the receipt',
        { timeout: realGitCaseTimeout(67) },
        () => {
            withMissingLane(({ repository, lane, head, git, port }) => {
                strandLane(resolveLaneTarget(lane, repository), 'abandoned', port({ pullRequests: [] }));

                expect(registration(git, lane)).toBeUndefined();
                expect(git(['rev-parse', `refs/sourdaw/strands/${LANE}`])).toBe(head);
                expect(readFileSync(join(repository, '.agents/lane-strands', `${LANE}.json`), 'utf8')).toContain(head);
                expect(git(['branch', '--list', BRANCH])).toBe('');
                expect(git(['merge-base', '--is-ancestor', head, `refs/sourdaw/strands/${LANE}`])).toBe('');
            });
        }
    );

    it('refuses to remove a lane whose pull request is still open', { timeout: realGitCaseTimeout(28) }, () => {
        withMissingLane(({ repository, lane, head, git, port }) => {
            expect(() =>
                removeLane(
                    resolveLaneTarget(lane, repository),
                    port({ pullRequests: [pullRequest({ headRefOid: head, state: 'OPEN', mergedAt: null })] })
                )
            ).toThrow('PR #42 is still active');
            expectStillRegisteredAndLocked(git, lane);
        });
    });

    it('refuses to strand a lane whose pull request is still open', { timeout: realGitCaseTimeout(29) }, () => {
        withMissingLane(({ repository, lane, head, git, port }) => {
            expect(() =>
                strandLane(
                    resolveLaneTarget(lane, repository),
                    'abandoned',
                    port({ pullRequests: [pullRequest({ headRefOid: head, state: 'OPEN', mergedAt: null })] })
                )
            ).toThrow('PR #42 is still active');
            expectStillRegisteredAndLocked(git, lane);
            expect(git(['for-each-ref', 'refs/sourdaw/strands'])).toBe('');
            expect(existsSync(join(repository, '.agents/lane-strands', `${LANE}.json`))).toBe(false);
        });
    });

    it.each(['remove', 'strand'])(
        '%s refuses an operation recorded in the administration directory',
        { timeout: realGitCaseTimeout(33) },
        (command) => {
            withMissingLane(({ repository, lane, head, git, port }) => {
                const administration = join(repository, '.git/worktrees', LANE);
                writeFileSync(join(administration, 'MERGE_HEAD'), `${head}\n`);
                const target = resolveLaneTarget(lane, repository);
                const run = () => runCommand(command, target, port);

                expect(run).toThrow('worktree has an active merge');
                expectStillRegisteredAndLocked(git, lane);
                expect(git(['for-each-ref', 'refs/sourdaw/strands'])).toBe('');
            });
        }
    );

    it.each(['remove', 'strand'])(
        '%s refuses a never-registered missing path',
        { timeout: realGitCaseTimeout(9) },
        (command) => {
            withMissingLane(({ repository, port }) => {
                const target = resolveLaneTarget('.agents/worktrees/never-registered', repository);
                const run = () => runCommand(command, target, port);

                expect(run).toThrow('is not a registered worktree');
            });
        }
    );

    it.each(['remove', 'strand'])(
        '%s refuses a registered missing lane outside the agent directory',
        { timeout: realGitCaseTimeout(10) },
        (command) => {
            withMissingLane(
                ({ repository, lane, git, port }) => {
                    const target = resolveLaneTarget(lane, repository);
                    const run = () => runCommand(command, target, port);

                    expect(run).toThrow('is not an agent worktree');
                    expectStillRegisteredAndLocked(git, lane);
                },
                { relativeLane: `elsewhere/${LANE}` }
            );
        }
    );

    describe('beside another lane with the same basename', () => {
        const options = { withSibling: true };

        function administrationOf(repository: string, name: string): string {
            return join(repository, '.git/worktrees', name);
        }

        function expectCollisionNames(repository: string, lane: string, sibling: string) {
            const recordedGitdir = (name: string) =>
                readFileSync(join(administrationOf(repository, name), 'gitdir'), 'utf8').trim();
            expect(recordedGitdir(LANE)).toBe(join(realpathSync(sibling), '.git'));
            expect(recordedGitdir(`${LANE}1`)).toBe(join(realpathSync(join(lane, '..')), LANE, '.git'));
        }

        type Outcome = (context: Pick<MissingLane, 'repository' | 'head' | 'git'>) => void;

        const keepsBranch: Outcome = ({ head, git }) => {
            expect(git(['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        };

        const pinsTipAndReceipts: Outcome = ({ repository, head, git }) => {
            expect(git(['rev-parse', `refs/sourdaw/strands/${LANE}`])).toBe(head);
            expect(readFileSync(join(repository, '.agents/lane-strands', `${LANE}.json`), 'utf8')).toContain(head);
        };

        it.each<[string, Outcome]>([
            ['remove', keepsBranch],
            ['strand', pinsTipAndReceipts],
        ])(
            '%s ignores an operation recorded for the other lane',
            { timeout: realGitCaseTimeout(93) },
            (command, expectOutcome) => {
                withMissingLane(({ repository, lane, head, sibling, git, port }) => {
                    expectCollisionNames(repository, lane, sibling);
                    writeFileSync(join(administrationOf(repository, LANE), 'MERGE_HEAD'), `${head}\n`);

                    runCommand(command, resolveLaneTarget(lane, repository), port);

                    expect(registration(git, lane)).toBeUndefined();
                    expect(registration(git, sibling)).toBeDefined();
                    expectOutcome({ repository, head, git });
                }, options);
            }
        );

        it.each(['remove', 'strand'])(
            '%s refuses an operation recorded for its own lane',
            { timeout: realGitCaseTimeout(32) },
            (command) => {
                withMissingLane(({ repository, lane, head, sibling, git, port }) => {
                    expectCollisionNames(repository, lane, sibling);
                    writeFileSync(join(administrationOf(repository, `${LANE}1`), 'MERGE_HEAD'), `${head}\n`);
                    const target = resolveLaneTarget(lane, repository);

                    expect(() => runCommand(command, target, port)).toThrow('worktree has an active merge');
                    expectStillRegisteredAndLocked(git, lane);
                    expect(registration(git, sibling)).toBeDefined();
                    expect(git(['for-each-ref', 'refs/sourdaw/strands'])).toBe('');
                }, options);
            }
        );
    });

    it(
        'refuses a plain directory recreated without .git at the registered lane path',
        { timeout: realGitCaseTimeout(11) },
        () => {
            withMissingLane(({ repository, lane, git, port }) => {
                mkdirSync(lane);
                writeFileSync(join(lane, 'notes.txt'), 'recreated\n');

                let thrown: unknown;
                try {
                    removeLane(resolveLaneTarget(lane, repository), port());
                } catch (error) {
                    thrown = error;
                }

                expect(thrown).toBeInstanceOf(LaneSafetyRefusal);
                expect((thrown as Error).message).toBe('worktree folder is missing .git');
                expectStillRegisteredAndLocked(git, lane);
                expect(readFileSync(join(lane, 'notes.txt'), 'utf8')).toBe('recreated\n');
            });
        }
    );
});

describe('laneIdentity, sameLaneIdentity, and isValidLaneIdentity', () => {
    it(
        'distinguishes present folders from absent administration identities and detects recreated entries',
        { timeout: realGitCaseTimeout(10) },
        () => {
            withGitFixture(({ repository, git }) => {
                const lanePath = join(repository, '.agents/worktrees/feature');
                mkdirSync(join(lanePath, '..'), { recursive: true });
                git(['worktree', 'add', '-b', 'feat/id', lanePath]);
                const canonicalLane = realpathSync(lanePath);
                const registered = parseWorktrees(git(['worktree', 'list', '--porcelain', '-z'])).find(
                    (entry) => entry.path === canonicalLane
                );
                expect(registered).toBeDefined();
                const shell = fixtureGitShell(repository);
                const locate = (path: string) => administrationDirectory(path, shell, realpathSync(repository));

                const present = laneIdentity(registered!, undefined, locate);
                expect(isValidLaneIdentity(present)).toBe(true);
                expect(present.directory).toBeDefined();
                expect(present.administration).toBeUndefined();

                rmSync(canonicalLane, { recursive: true });
                const absent = laneIdentity(registered!, undefined, locate);
                expect(isValidLaneIdentity(absent)).toBe(true);
                expect(absent.directory).toBeUndefined();
                expect(absent.administration).toBeDefined();
                if (absent.administration === undefined) {
                    throw new Error('expected absent lane identity to record administration metadata');
                }
                expect(sameLaneIdentity(present, absent)).toBe(false);
                expect(sameLaneIdentity(absent, laneIdentity(registered!, undefined, locate))).toBe(true);
                expect(
                    sameLaneIdentity(absent, {
                        path: absent.path,
                        head: absent.head,
                        branch: absent.branch,
                        detached: absent.detached,
                        customLaneId: absent.customLaneId,
                        administration: {
                            path: `${absent.administration.path}-other`,
                            directory: absent.administration.directory,
                        },
                    })
                ).toBe(false);

                git(['worktree', 'remove', canonicalLane]);
                git(['worktree', 'add', canonicalLane, 'feat/id']);
                const recreatedPresent = laneIdentity(registered!, undefined, locate);
                expect(sameLaneIdentity(present, recreatedPresent)).toBe(false);

                rmSync(canonicalLane, { recursive: true });
                const recreatedAbsent = laneIdentity(registered!, undefined, locate);
                expect(sameLaneIdentity(absent, recreatedAbsent)).toBe(false);
            });
        }
    );

    it(
        'covers laneIdentity refusal and error paths for non-canonical, symlinked, and missing lookup entries',
        { timeout: realGitCaseTimeout(3) },
        () => {
            withGitFixture(({ repository }) => {
                const repo = realpathSync(repository);
                const targetPath = join(repo, '.agents/worktrees/feature');
                mkdirSync(join(targetPath, '..'), { recursive: true });
                const fileEntry = worktree({ path: targetPath });

                writeFileSync(targetPath, 'not a directory');
                expect(() => laneIdentity(fileEntry)).toThrow(LaneSafetyRefusal);
                rmSync(targetPath);

                const outside = join(repo, 'real-dir');
                mkdirSync(outside);
                symlinkSync(outside, targetPath, 'dir');
                expect(() => laneIdentity(fileEntry)).toThrow(LaneSafetyRefusal);
                rmSync(targetPath);

                expect(() => laneIdentity(fileEntry)).toThrow(
                    'cannot identify absent worktree without administration directory lookup'
                );

                const linkAdmin = join(repo, 'link-admin');
                symlinkSync(outside, linkAdmin, 'dir');
                expect(() => laneIdentity(fileEntry, undefined, () => linkAdmin)).toThrow(LaneSafetyRefusal);
            });
        }
    );

    it.each([
        ['null', null],
        ['empty path', { path: '', head: 'h', detached: false, directory: { dev: 1, ino: 2, birthtimeMs: 3 } }],
        ['empty head', { path: '/a', head: '', detached: false, directory: { dev: 1, ino: 2, birthtimeMs: 3 } }],
        ['missing both directory and administration', { path: '/a', head: 'h', detached: false }],
        [
            'both directory and administration',
            {
                path: '/a',
                head: 'h',
                detached: false,
                directory: { dev: 1, ino: 2, birthtimeMs: 3 },
                administration: { path: '/g', directory: { dev: 1, ino: 2, birthtimeMs: 3 } },
            },
        ],
        [
            'negative stat field',
            { path: '/a', head: 'h', detached: false, directory: { dev: -1, ino: 2, birthtimeMs: 3 } },
        ],
        [
            'NaN stat field',
            { path: '/a', head: 'h', detached: false, directory: { dev: Number.NaN, ino: 2, birthtimeMs: 3 } },
        ],
        [
            'Infinity stat field',
            {
                path: '/a',
                head: 'h',
                detached: false,
                directory: { dev: 1, ino: Number.POSITIVE_INFINITY, birthtimeMs: 3 },
            },
        ],
        [
            'empty administration path',
            {
                path: '/a',
                head: 'h',
                detached: false,
                administration: { path: '', directory: { dev: 1, ino: 2, birthtimeMs: 3 } },
            },
        ],
        [
            'relative administration path',
            {
                path: '/a',
                head: 'h',
                detached: false,
                administration: { path: 'relative/admin', directory: { dev: 1, ino: 2, birthtimeMs: 3 } },
            },
        ],
        [
            'invalid customLaneId',
            {
                path: '/a',
                head: 'h',
                detached: false,
                customLaneId: 'not-a-custom-id',
                directory: { dev: 1, ino: 2, birthtimeMs: 3 },
            },
        ],
    ])('rejects invalid identity shape: %s', (_label, value) => {
        expect(isValidLaneIdentity(value)).toBe(false);
    });
});

describe('administrationDirectory hardening', () => {
    it(
        'refuses symlinked worktrees registry, skips symlinked entries/gitdir, ignores dangling unrelated gitdir, and canonicalizes common dir',
        { timeout: realGitCaseTimeout(7) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const lane = join(repo, '.agents/worktrees/feature');
                mkdirSync(join(lane, '..'), { recursive: true });
                git(['worktree', 'add', '-b', 'feat/admin', lane]);
                const canonicalLane = realpathSync(lane);
                rmSync(canonicalLane, { recursive: true });

                const repoAlias = join(repo, 'repo-alias');
                symlinkSync(repo, repoAlias, 'dir');
                const realShell = fixtureGitShell(repo);

                const expectedAdmin = realpathSync(join(repo, '.git/worktrees/feature'));
                const aliasedCommonShell: ShellRunner = {
                    capture: () => join(repoAlias, '.git'),
                    run: () => undefined,
                };
                expect(administrationDirectory(canonicalLane, aliasedCommonShell, repoAlias)).toBe(expectedAdmin);

                const danglingAdmin = join(repo, '.git/worktrees/dangling-other');
                const danglingLink = join(repo, 'dangling-target');
                symlinkSync(join(repo, 'does-not-exist'), danglingLink);
                mkdirSync(danglingAdmin);
                writeFileSync(join(danglingAdmin, 'gitdir'), `${join(danglingLink, '.git')}\n`);
                const loopA = join(repo, 'loop-a');
                const loopB = join(repo, 'loop-b');
                symlinkSync(loopB, loopA);
                symlinkSync(loopA, loopB);
                const loopAdmin = join(repo, '.git/worktrees/loop-other');
                mkdirSync(loopAdmin);
                writeFileSync(join(loopAdmin, 'gitdir'), `${join(loopA, '.git')}\n`);
                const nulAdmin = join(repo, '.git/worktrees/nul-other');
                mkdirSync(nulAdmin);
                writeFileSync(join(nulAdmin, 'gitdir'), `${join(repo, 'x')}\0y\n`);
                const symlinkEntry = join(repo, '.git/worktrees/symlink-entry');
                symlinkSync(expectedAdmin, symlinkEntry, 'dir');
                expect(administrationDirectory(canonicalLane, realShell, repo)).toBe(expectedAdmin);

                const gitdirFile = join(expectedAdmin, 'gitdir');
                const gitdirBackup = join(repo, 'saved-gitdir');
                writeFileSync(gitdirBackup, readFileSync(gitdirFile));
                rmSync(gitdirFile);
                symlinkSync(gitdirBackup, gitdirFile);
                expect(() => administrationDirectory(canonicalLane, realShell, repo)).toThrow(
                    'cannot locate the administration directory'
                );
                rmSync(gitdirFile);
                writeFileSync(gitdirFile, readFileSync(gitdirBackup));

                const registry = join(repo, '.git/worktrees');
                const movedRegistry = join(repo, 'moved-worktrees');
                execFileSync('mv', [registry, movedRegistry]);
                symlinkSync(movedRegistry, registry, 'dir');
                expect(() => administrationDirectory(canonicalLane, realShell, repo)).toThrow(
                    'cannot locate the administration directory'
                );
                rmSync(registry);
                execFileSync('mv', [movedRegistry, registry]);
            });
        }
    );
});

describe('shellPort worktree checkout validation', () => {
    it.each([
        'missing .git',
        'dangling .git symlink',
        'fake gitdir pointing to primary',
        'empty .git file',
        'regular file at path',
        'gitdir through regular file',
        'gitdir symlink loop',
        'gitdir with NUL byte',
        'sibling worktree admin dir',
    ])('refuses %s as LaneSafetyRefusal', { timeout: realGitCaseTimeout(7) }, (kind) => {
        withGitFixture(({ repository, git }) => {
            const repo = realpathSync(repository);
            const lane = join(repo, '.agents/worktrees/recreated');
            mkdirSync(join(lane, '..'), { recursive: true });
            if (kind === 'regular file at path') {
                writeFileSync(lane, 'not a dir');
            } else {
                mkdirSync(lane);
                if (kind === 'dangling .git symlink') {
                    symlinkSync(join(repo, 'missing-git-target'), join(lane, '.git'));
                } else if (kind === 'fake gitdir pointing to primary') {
                    writeFileSync(join(lane, '.git'), `gitdir: ${join(repo, '.git')}\n`);
                } else if (kind === 'empty .git file') {
                    writeFileSync(join(lane, '.git'), '');
                } else if (kind === 'gitdir through regular file') {
                    const blocker = join(repo, 'blocker-file');
                    writeFileSync(blocker, 'not a dir');
                    writeFileSync(join(lane, '.git'), `gitdir: ${join(blocker, 'child')}\n`);
                } else if (kind === 'gitdir symlink loop') {
                    const loopA = join(repo, 'loop-a');
                    const loopB = join(repo, 'loop-b');
                    symlinkSync(loopB, loopA);
                    symlinkSync(loopA, loopB);
                    writeFileSync(join(lane, '.git'), `gitdir: ${loopA}\n`);
                } else if (kind === 'gitdir with NUL byte') {
                    writeFileSync(join(lane, '.git'), `gitdir: ${join(repo, '.git/worktrees/x')}\0y\n`);
                } else if (kind === 'sibling worktree admin dir') {
                    const sibling = join(repo, '.agents/worktrees/sibling');
                    git(['worktree', 'add', '-b', 'feat/sibling', sibling]);
                    writeFileSync(join(lane, '.git'), `gitdir: ${join(repo, '.git/worktrees/sibling')}\n`);
                }
            }
            const port = shellPort(fixtureGitShell(repo), repo);

            expect(() => port.dirty(lane, 'unreadable-head')).toThrow(LaneSafetyRefusal);
            expect(() => port.operation(lane)).toThrow(LaneSafetyRefusal);
            expect(() => port.ignored(lane)).toThrow(LaneSafetyRefusal);
        });
    });

    it(
        'refuses nested git init on dirty and operation as LaneSafetyRefusal',
        { timeout: realGitCaseTimeout(6) },
        () => {
            withGitFixture(({ repository }) => {
                const repo = realpathSync(repository);
                const lane = join(repo, '.agents/worktrees/recreated');
                mkdirSync(lane, { recursive: true });
                runFixtureGit(['-C', lane, 'init', '-b', 'main'], { cwd: repo });
                const port = shellPort(fixtureGitShell(repo), repo);

                expect(() => port.dirty(lane, 'unreadable-head')).toThrow(LaneSafetyRefusal);
                expect(() => port.operation(lane)).toThrow(LaneSafetyRefusal);
            });
        }
    );
});

describe('failed removal ownership preservation (#5706)', () => {
    function setupAuthorLane(repo: string, git: (args: string[], cwd?: string) => string, name = 'feature') {
        if (!existsSync(join(repo, '.gitignore'))) {
            writeFileSync(join(repo, '.gitignore'), 'node_modules/\ndist/\n.env\n');
            git(['add', '.gitignore']);
            git(['commit', '-m', 'ignore build outputs']);
        }
        const lane = join(repo, '.agents/worktrees', name);
        mkdirSync(join(lane, '..'), { recursive: true });
        git(['worktree', 'add', '-b', `feat/${name}`, lane]);
        git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
        const resolvedLane = realpathSync(lane);
        const head = git(['rev-parse', 'HEAD'], resolvedLane);
        const adminPath = realpathSync(join(repo, '.git/worktrees', name));
        mkdirSync(join(resolvedLane, 'node_modules', 'pkg'), { recursive: true });
        writeFileSync(join(resolvedLane, 'node_modules', 'pkg', 'index.js'), 'export {};\n');
        const realShell = fixtureGitShell(repo);
        const recordPath = join(
            repo,
            '.git',
            'sourdaw-failed-removal-ownership',
            `${createHash('sha256').update(resolvedLane).digest('hex')}.json`
        );
        const mergedPr = pullRequest({ headRefName: `feat/${name}`, headRefOid: head });
        const makePort = (overrides: Partial<LaneRemovalPort> = {}): LaneRemovalPort => ({
            ...shellPort(realShell, repo),
            fetch: () => undefined,
            repository: () => 'jcosta33/sourdaw',
            currentDirectory: () => repo,
            active: () => false,
            remoteHead: () => undefined,
            pullRequests: () => [mergedPr],
            ...overrides,
        });
        return { lane: resolvedLane, head, adminPath, recordPath, mergedPr, makePort, realShell };
    }

    function dropRegistrationAndFail(adminPath: string, message = 'ENOTEMPTY: directory not empty') {
        return () => {
            rmSync(adminPath, { recursive: true, force: true });
            throw new Error(message);
        };
    }

    it(
        'preserves ownership when native removal drops registration and leaves the directory behind, then retries cleanly',
        { timeout: realGitCaseTimeout(77) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                writeGuardFailureReceipt(repo, {
                    version: 1,
                    lane: 'feature',
                    branch: 'feat/feature',
                    headSha: f.head,
                    failedAt: '2026-10-28T00:00:00Z',
                    reason: 'memory',
                    command: 'pnpm',
                    args: ['test:run'],
                    profile: 'focused',
                    peakRssBytes: 10,
                    maxRssBytes: 5,
                    durationMs: 100,
                });

                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY: directory not empty'
                );
                expect(existsSync(f.lane)).toBe(true);
                expect(existsSync(f.recordPath)).toBe(true);
                expect(git(['worktree', 'list', '--porcelain', '-z'])).not.toContain(f.lane);
                expect(existsSync(guardFailureReceiptPath(repo, 'feature'))).toBe(true);

                const record: unknown = JSON.parse(readFileSync(f.recordPath, 'utf8'));
                expect(record).toMatchObject({
                    version: 1,
                    gitfilePresent: true,
                    lockReason: AUTHOR_LOCK_REASON,
                    detached: false,
                    failureReason: 'ENOTEMPTY: directory not empty',
                });

                removeLane(f.lane, f.makePort());

                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
                expect(existsSync(guardFailureReceiptPath(repo, 'feature'))).toBe(false);
                expect(git(['branch', '--list', 'feat/feature'])).toContain('feat/feature');
            });
        }
    );

    it(
        'retries an owned remainder for a superseded pull request with a merged replacement',
        { timeout: realGitCaseTimeout(76) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                const closedPr = supersededPullRequest({ headRefName: 'feat/feature', headRefOid: f.head });
                const overrides: Partial<LaneRemovalPort> = {
                    pullRequests: () => [closedPr],
                    comments: () => [supersessionReceipt(99, {}, f.head)],
                    stateEvents: () => [stateEvent('closed')],
                    replacement: () => ({
                        number: 99,
                        state: 'MERGED',
                        baseRefName: 'main',
                        mergedAt: '2026-08-20T00:00:00Z',
                    }),
                };

                expect(() =>
                    removeLane(f.lane, f.makePort({ ...overrides, remove: dropRegistrationAndFail(f.adminPath) }))
                ).toThrow('ENOTEMPTY');
                expect(existsSync(f.recordPath)).toBe(true);

                removeLane(f.lane, f.makePort(overrides));

                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
                expect(git(['branch', '--list', 'feat/feature'])).toContain('feat/feature');
            });
        }
    );

    it.each([
        [
            'PR is now OPEN',
            (head: string) => ({
                pullRequests: () => [
                    pullRequest({ state: 'OPEN', headRefName: 'feat/feature', headRefOid: head, mergedAt: null }),
                ],
            }),
            /still active/,
        ],
        ['remote head moved', () => ({ remoteHead: () => 'moved-head-sha' }), /head ownership is unproven/],
    ])(
        'enforces live PR proof on retry when %s',
        { timeout: realGitCaseTimeout(75) },
        (_label, makeOverrides, pattern) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );

                expect(() => removeLane(f.lane, f.makePort(makeOverrides(f.head)))).toThrow(pattern);
                expect(existsSync(f.lane)).toBe(true);
                expect(existsSync(f.recordPath)).toBe(true);
            });
        }
    );

    it(
        'updates the subset digest on partial retry failure and recovers after chmod u+w',
        { timeout: realGitCaseTimeout(79) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                const lockedDir = join(f.lane, 'dist', 'readonly-dir');
                mkdirSync(lockedDir, { recursive: true });
                writeFileSync(join(lockedDir, 'file.txt'), 'stuck\n');

                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                const initialRecord: unknown = JSON.parse(readFileSync(f.recordPath, 'utf8'));
                const initialDigest =
                    typeof initialRecord === 'object' &&
                    initialRecord !== null &&
                    'remainderDigest' in initialRecord &&
                    typeof initialRecord.remainderDigest === 'string'
                        ? initialRecord.remainderDigest
                        : undefined;
                expect(initialDigest).toMatch(/^[a-f0-9]{64}$/);

                chmodSync(lockedDir, 0o555);
                try {
                    expect(() => removeLane(f.lane, f.makePort())).toThrow();
                    expect(existsSync(f.lane)).toBe(true);
                    expect(existsSync(f.recordPath)).toBe(true);
                    const updatedRecord: unknown = JSON.parse(readFileSync(f.recordPath, 'utf8'));
                    expect(updatedRecord).toMatchObject({ gitfilePresent: false });
                    expect(updatedRecord).not.toMatchObject({ remainderDigest: initialDigest });
                } finally {
                    chmodSync(lockedDir, 0o755);
                }

                removeLane(f.lane, f.makePort());
                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it(
        'does not preserve ownership for unlocked branch lanes (#5706 invariant)',
        { timeout: realGitCaseTimeout(73) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git, 'unlocked-feature');
                git(['worktree', 'unlock', f.lane]);

                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it(
        'relocks natively and writes no ownership record when registration survives failed removal',
        { timeout: realGitCaseTimeout(73) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);

                expect(() =>
                    removeLane(
                        f.lane,
                        f.makePort({
                            remove: () => {
                                throw new Error('transient remove error');
                            },
                        })
                    )
                ).toThrow('transient remove error');

                expect(existsSync(f.recordPath)).toBe(false);
                const listed = parseWorktrees(git(['worktree', 'list', '--porcelain', '-z']));
                const survivor = listed.find((wt) => wt.path === f.lane);
                expect(survivor?.locked).toBe(true);
                expect(survivor?.lockReason).toBe(AUTHOR_LOCK_REASON);
            });
        }
    );

    it(
        'writes no ownership record when folder was already absent before removal',
        { timeout: realGitCaseTimeout(71) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                rmSync(f.lane, { recursive: true, force: true });

                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it('refuses a foreign unregistered directory with no record', { timeout: realGitCaseTimeout(5) }, () => {
        withGitFixture(({ repository, git }) => {
            const repo = realpathSync(repository);
            const foreign = join(repo, '.agents/worktrees/foreign');
            mkdirSync(foreign, { recursive: true });
            const resolved = realpathSync(foreign);
            const realShell = fixtureGitShell(repo);
            expect(() =>
                removeLane(resolved, {
                    ...shellPort(realShell, repo),
                    fetch: () => undefined,
                    repository: () => 'jcosta33/sourdaw',
                    currentDirectory: () => repo,
                    active: () => false,
                })
            ).toThrow(`${resolved} is not a registered worktree`);
            expect(existsSync(resolved)).toBe(true);
            expect(git(['worktree', 'list', '--porcelain', '-z'])).not.toContain(resolved);
        });
    });

    it.each([
        'symlink target',
        'regular file target',
        'recreated directory',
        'same-length same-ms tracked edit',
        'new untracked file',
        'new .env file',
        'new dist/.env file',
        'tampered .git dir',
        'tampered .git symlink',
        'tampered .git content',
        'nested .git entry',
        'active process',
        'currentDirectory inside remainder',
        'symlinked ownership dir',
        'corrupt record json',
    ])(
        'refuses tampered or unsafe retry (%s) without deleting directory',
        { timeout: realGitCaseTimeout(75) },
        (kind) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                const decoy = join(repo, 'decoy');
                mkdirSync(decoy, { recursive: true });
                let portOverrides: Partial<LaneRemovalPort> = {};
                let cleanupMove: (() => void) | undefined;

                if (kind === 'symlink target') {
                    const moved = join(repo, 'moved-lane');
                    execFileSync('mv', [f.lane, moved]);
                    symlinkSync(decoy, f.lane, 'dir');
                } else if (kind === 'regular file target') {
                    rmSync(f.lane, { recursive: true, force: true });
                    writeFileSync(f.lane, 'not a dir');
                } else if (kind === 'recreated directory') {
                    const backup = join(repo, 'backup-lane');
                    execFileSync('cp', ['-a', f.lane, backup]);
                    rmSync(f.lane, { recursive: true, force: true });
                    execFileSync('mv', [backup, f.lane]);
                } else if (kind === 'same-length same-ms tracked edit') {
                    const tracked = join(f.lane, 'tracked.txt');
                    const stat = statSync(tracked);
                    writeFileSync(tracked, 'FIXTURE\n');
                    utimesSync(tracked, stat.atime, stat.mtime);
                } else if (kind === 'new untracked file') {
                    writeFileSync(join(f.lane, 'extra.txt'), 'untracked\n');
                } else if (kind === 'new .env file') {
                    writeFileSync(join(f.lane, '.env'), 'SECRET_VALUE=1\n');
                } else if (kind === 'new dist/.env file') {
                    mkdirSync(join(f.lane, 'dist'), { recursive: true });
                    writeFileSync(join(f.lane, 'dist', '.env'), 'SECRET_VALUE=1\n');
                } else if (kind === 'tampered .git dir') {
                    rmSync(join(f.lane, '.git'));
                    mkdirSync(join(f.lane, '.git'));
                } else if (kind === 'tampered .git symlink') {
                    rmSync(join(f.lane, '.git'));
                    symlinkSync(join(decoy, 'fake'), join(f.lane, '.git'));
                } else if (kind === 'tampered .git content') {
                    writeFileSync(join(f.lane, '.git'), `gitdir: ${decoy}\n`);
                } else if (kind === 'nested .git entry') {
                    mkdirSync(join(f.lane, 'sub', '.git'), { recursive: true });
                } else if (kind === 'active process') {
                    portOverrides = { active: () => true };
                } else if (kind === 'currentDirectory inside remainder') {
                    portOverrides = { currentDirectory: () => f.lane };
                } else if (kind === 'symlinked ownership dir') {
                    const storageDir = join(repo, '.git', 'sourdaw-failed-removal-ownership');
                    const movedStorage = join(repo, 'moved-ownership');
                    execFileSync('mv', [storageDir, movedStorage]);
                    symlinkSync(movedStorage, storageDir, 'dir');
                    cleanupMove = () => {
                        rmSync(storageDir);
                        execFileSync('mv', [movedStorage, storageDir]);
                    };
                } else if (kind === 'corrupt record json') {
                    writeFileSync(f.recordPath, '{not valid json');
                }

                try {
                    expect(() => removeLane(f.lane, f.makePort(portOverrides))).toThrow(LaneSafetyRefusal);
                    expect(existsSync(f.lane)).toBe(true);
                    expect(readdirSync(decoy)).toEqual([]);
                } finally {
                    cleanupMove?.();
                }
            });
        }
    );

    it.each([
        'mismatched gitfileContent pointing to active sibling',
        'administrationPath with worktrees/..',
        'administrationPath with NUL byte',
        'regular file at administrationPath',
        'duplicate json key',
        'unknown json key',
        'symlinked record file',
    ])(
        'refuses tampered ownership record (%s) without deleting directory',
        { timeout: realGitCaseTimeout(76) },
        (kind) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                const raw = readFileSync(f.recordPath, 'utf8');
                const parsed: unknown = JSON.parse(raw);
                if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                    throw new Error('expected ownership record object');
                }
                if (kind === 'mismatched gitfileContent pointing to active sibling') {
                    const sibling = join(repo, '.agents/worktrees/sibling');
                    git(['worktree', 'add', '-b', 'feat/sibling', sibling]);
                    const siblingAdmin = realpathSync(join(repo, '.git/worktrees/sibling'));
                    writeFileSync(
                        f.recordPath,
                        JSON.stringify({ ...parsed, gitfileContent: `gitdir: ${siblingAdmin}` })
                    );
                } else if (kind === 'administrationPath with worktrees/..') {
                    writeFileSync(
                        f.recordPath,
                        JSON.stringify({ ...parsed, administrationPath: join(repo, '.git/worktrees/..') })
                    );
                } else if (kind === 'administrationPath with NUL byte') {
                    writeFileSync(
                        f.recordPath,
                        JSON.stringify({ ...parsed, administrationPath: `${f.adminPath}\0evil` })
                    );
                } else if (kind === 'regular file at administrationPath') {
                    writeFileSync(f.adminPath, 'not a directory');
                } else if (kind === 'duplicate json key') {
                    const dup = raw.replace('"version": 1,', '"version": 1,\n  "version": 1,');
                    writeFileSync(f.recordPath, dup);
                } else if (kind === 'unknown json key') {
                    writeFileSync(f.recordPath, JSON.stringify({ ...parsed, unexpected: true }));
                } else if (kind === 'symlinked record file') {
                    const copy = join(repo, 'record-copy.json');
                    writeFileSync(copy, raw);
                    rmSync(f.recordPath);
                    symlinkSync(copy, f.recordPath);
                }

                expect(() => removeLane(f.lane, f.makePort())).toThrow(LaneSafetyRefusal);
                expect(existsSync(f.lane)).toBe(true);
            });
        }
    );

    it.each(['node_modules/pkg/index.js', 'src/target/config.ts'])(
        'refuses same-size same-mtimeMs in-place rewrite in %s',
        { timeout: realGitCaseTimeout(77) },
        (relPath) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                mkdirSync(join(repo, 'src', 'target'), { recursive: true });
                writeFileSync(join(repo, 'src', 'target', 'config.ts'), 'export const a = 1;\n');
                git(['add', 'src/target/config.ts']);
                git(['commit', '-m', 'add src/target/config.ts']);
                const f = setupAuthorLane(repo, git);
                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );

                const targetFile = join(f.lane, relPath);
                const before = readFileSync(targetFile, 'utf8');
                const stat = statSync(targetFile);
                const rewritten = before.replace(/[a-z]/i, (ch) =>
                    ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()
                );
                expect(rewritten.length).toBe(before.length);
                expect(rewritten).not.toBe(before);
                writeFileSync(targetFile, rewritten);
                utimesSync(targetFile, stat.atime, stat.mtime);

                expect(() => removeLane(f.lane, f.makePort())).toThrow(LaneSafetyRefusal);
                expect(existsSync(f.lane)).toBe(true);
            });
        }
    );

    it(
        'keeps the original digest when an extra file appears during a failed partial retry',
        { timeout: realGitCaseTimeout(79) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                const originalRecord = readFileSync(f.recordPath, 'utf8');
                const ownershipModule = resolve(import.meta.dirname, '..', 'laneRemovalOwnership.ts');
                const script = `
                    import fs from 'node:fs';
                    import { spawnSync } from 'node:child_process';
                    import { syncBuiltinESMExports } from 'node:module';
                    const lane = ${JSON.stringify(f.lane)};
                    const repo = ${JSON.stringify(repo)};
                    const originalRmSync = fs.rmSync;
                    fs.rmSync = (target, opts) => {
                        if (target === lane) {
                            fs.writeFileSync(lane + '/injected-during-rm.txt', 'race');
                            const err = new Error('EACCES: simulated partial failure');
                            err.code = 'EACCES';
                            throw err;
                        }
                        return originalRmSync(target, opts);
                    };
                    syncBuiltinESMExports();
                    const { shellFailedRemovalOwnershipPort } = await import(${JSON.stringify(ownershipModule)});
                    const shell = {
                        capture: (cmd, args) => {
                            const result = spawnSync(cmd, args, {
                                cwd: repo,
                                encoding: 'utf8',
                                timeout: ${FIXTURE_GIT_CHILD_TIMEOUT_MS},
                            });
                            if (result.error !== undefined) {
                                throw result.error;
                            }
                            if (result.status !== 0) {
                                throw new Error(
                                    result.stderr.trim() ||
                                        cmd + ' ' + args.join(' ') + ' failed with exit ' + String(result.status ?? result.signal)
                                );
                            }
                            return result.stdout.trim();
                        },
                    };
                    const port = shellFailedRemovalOwnershipPort(shell, repo);
                    const record = port.read(lane);
                    let message = '';
                    try {
                        port.removeRemainder(lane, record);
                    } catch (err) {
                        message = err instanceof Error ? err.message : String(err);
                    }
                    console.log(JSON.stringify({ message }));
                `;
                const nodeResult = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
                    cwd: repo,
                    env: fixtureGitEnv(),
                    encoding: 'utf8',
                    timeout: FIXTURE_GIT_CHILD_TIMEOUT_MS * 4,
                });
                if (nodeResult.error !== undefined) {
                    throw nodeResult.error;
                }
                if (nodeResult.status !== 0) {
                    throw new Error(
                        nodeResult.stderr.trim() ||
                            `node partial retry script failed with exit ${String(nodeResult.status ?? nodeResult.signal)}`
                    );
                }
                const raw = nodeResult.stdout.trim();
                expect(raw).toContain('EACCES: simulated partial failure');
                expect(readFileSync(f.recordPath, 'utf8')).toBe(originalRecord);
                expect(() => removeLane(f.lane, f.makePort())).toThrow(LaneSafetyRefusal);
                expect(existsSync(f.lane)).toBe(true);
            });
        }
    );

    it(
        'preserves plain Error class when preserve throws LaneSafetyRefusal and preserves LaneSafetyRefusal otherwise',
        { timeout: realGitCaseTimeout(139) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupAuthorLane(repo, git);
                const baseOwnership = shellPort(f.realShell, repo).ownership!;
                const throwingOwnership = {
                    ...baseOwnership,
                    preserve: () => {
                        throw new LaneSafetyRefusal('preserve refused tampered directory');
                    },
                };

                let plainThrown: unknown;
                try {
                    removeLane(
                        f.lane,
                        f.makePort({
                            ownership: throwingOwnership,
                            remove: dropRegistrationAndFail(f.adminPath, 'ENOTEMPTY: directory not empty'),
                        })
                    );
                } catch (error) {
                    plainThrown = error;
                }
                expect(plainThrown).toBeInstanceOf(Error);
                expect(plainThrown).not.toBeInstanceOf(LaneSafetyRefusal);
                expect(plainThrown instanceof Error ? plainThrown.message : '').toContain(
                    'ENOTEMPTY: directory not empty'
                );
                expect(plainThrown instanceof Error ? plainThrown.message : '').toContain(
                    'preserve refused tampered directory'
                );

                const f2 = setupAuthorLane(repo, git, 'feature-two');
                let refusalThrown: unknown;
                try {
                    removeLane(
                        f2.lane,
                        f2.makePort({
                            ownership: throwingOwnership,
                            remove: () => {
                                rmSync(f2.adminPath, { recursive: true, force: true });
                                throw new LaneSafetyRefusal('git refused removal');
                            },
                        })
                    );
                } catch (error) {
                    refusalThrown = error;
                }
                expect(refusalThrown).toBeInstanceOf(LaneSafetyRefusal);
                expect(refusalThrown instanceof Error ? refusalThrown.message : '').toBe('git refused removal');
            });
        }
    );
});

describe('detached review-probe failed-removal recovery (#5186)', () => {
    function setupReviewLane(
        repo: string,
        git: (args: string[], cwd?: string) => string,
        options: {
            relativePath?: string;
            prNumber?: number;
            locked?: boolean;
            lockReason?: string;
            withNodeModules?: boolean;
        } = {}
    ) {
        if (!existsSync(join(repo, '.gitignore'))) {
            writeFileSync(join(repo, '.gitignore'), 'node_modules/\ndist/\n.env\n');
            git(['add', '.gitignore']);
            git(['commit', '-m', 'ignore build outputs']);
        }
        const relativePath = options.relativePath ?? '.agents/review-worktrees/5091-93a-permission';
        const prNumber = options.prNumber ?? 5091;
        const head = git(['rev-parse', 'HEAD']);
        const lane = join(repo, relativePath);
        mkdirSync(join(lane, '..'), { recursive: true });
        git(['worktree', 'add', '--detach', lane, head]);
        if (options.locked) {
            git(['worktree', 'lock', '--reason', options.lockReason ?? AUTHOR_LOCK_REASON, lane]);
        }
        const resolvedLane = realpathSync(lane);
        const dotGit = readFileSync(join(resolvedLane, '.git'), 'utf8').trim();
        const adminPath = realpathSync(resolve(resolvedLane, dotGit.slice('gitdir: '.length)));
        if (options.withNodeModules) {
            mkdirSync(join(resolvedLane, 'node_modules', 'pkg'), { recursive: true });
            writeFileSync(join(resolvedLane, 'node_modules', 'pkg', 'index.js'), 'export {};\n');
        }
        const realShell = fixtureGitShell(repo);
        const recordPath = join(
            repo,
            '.git',
            'sourdaw-failed-removal-ownership',
            `${createHash('sha256').update(resolvedLane).digest('hex')}.json`
        );
        const mergedPr = pullRequest({ number: prNumber, headRefOid: head });
        const makePort = (overrides: Partial<LaneRemovalPort> = {}): LaneRemovalPort => ({
            ...shellPort(realShell, repo),
            fetch: () => undefined,
            repository: () => 'jcosta33/sourdaw',
            currentDirectory: () => repo,
            active: () => false,
            remoteHead: () => undefined,
            commitPullRequests: () => [mergedPr],
            pullRequests: () => [mergedPr],
            ...overrides,
        });
        return { lane: resolvedLane, head, adminPath, recordPath, mergedPr, makePort, realShell };
    }

    function dropRegistrationAndFail(adminPath: string, message = 'ENOTEMPTY: directory not empty') {
        return () => {
            rmSync(adminPath, { recursive: true, force: true });
            throw new Error(message);
        };
    }

    function ownershipRecordPathFor(repo: string, target: string): string {
        return join(
            repo,
            '.git',
            'sourdaw-failed-removal-ownership',
            `${createHash('sha256').update(resolve(target)).digest('hex')}.json`
        );
    }

    function readRecordJson(path: string): Record<string, unknown> {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error(`expected ownership record object at ${path}`);
        }
        return Object.fromEntries(Object.entries(parsed));
    }

    it(
        'recovers an unlocked detached review probe leaving only the .git pointer',
        { timeout: realGitCaseTimeout(78) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, {
                    relativePath: '.agents/review-worktrees/5091-93a-permission',
                    prNumber: 5091,
                });
                expect(() =>
                    removeLane(
                        f.lane,
                        f.makePort({
                            remove: () => {
                                rmSync(f.adminPath, { recursive: true, force: true });
                                for (const entry of readdirSync(f.lane)) {
                                    if (entry !== '.git') {
                                        rmSync(join(f.lane, entry), { recursive: true, force: true });
                                    }
                                }
                                throw new Error('EACCES: failed removing .git');
                            },
                        })
                    )
                ).toThrow('EACCES: failed removing .git');

                expect(readdirSync(f.lane)).toEqual(['.git']);
                expect(existsSync(f.recordPath)).toBe(true);
                const record = readRecordJson(f.recordPath);
                expect(record).toMatchObject({
                    version: 1,
                    detached: true,
                    gitfilePresent: true,
                    failureReason: 'EACCES: failed removing .git',
                });
                expect(record.branch).toBeUndefined();
                expect(record.lockReason).toBeUndefined();
                expect(record.customLaneId).toBeUndefined();

                removeLane(f.lane, f.makePort());
                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it(
        'recovers an unlocked detached review probe when .git and registration are gone but files remain',
        { timeout: realGitCaseTimeout(78) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, {
                    relativePath: '.agents/review-worktrees/5091-93a-modes',
                    prNumber: 5091,
                    withNodeModules: true,
                });
                expect(() =>
                    removeLane(
                        f.lane,
                        f.makePort({
                            remove: () => {
                                rmSync(f.adminPath, { recursive: true, force: true });
                                rmSync(join(f.lane, '.git'), { force: true });
                                throw new Error('ENOTEMPTY: node_modules remained');
                            },
                        })
                    )
                ).toThrow('ENOTEMPTY: node_modules remained');

                expect(existsSync(join(f.lane, '.git'))).toBe(false);
                expect(existsSync(join(f.lane, 'node_modules', 'pkg', 'index.js'))).toBe(true);
                expect(existsSync(f.recordPath)).toBe(true);
                const record = readRecordJson(f.recordPath);
                expect(record).toMatchObject({
                    version: 1,
                    detached: true,
                    gitfilePresent: false,
                    remainderDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
                    failureReason: 'ENOTEMPTY: node_modules remained',
                });
                expect(record.branch).toBeUndefined();
                expect(record.lockReason).toBeUndefined();

                removeLane(f.lane, f.makePort());
                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it(
        'preserves author lockReason on registration drop and restores lock when registration survives',
        { timeout: realGitCaseTimeout(144) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, {
                    relativePath: '.agents/review-worktrees/5091-locked',
                    prNumber: 5091,
                    locked: true,
                    lockReason: AUTHOR_LOCK_REASON,
                });

                expect(() =>
                    removeLane(
                        f.lane,
                        f.makePort({
                            remove: () => {
                                throw new Error('transient remove error');
                            },
                        })
                    )
                ).toThrow('transient remove error');
                expect(existsSync(f.recordPath)).toBe(false);
                const survivor = parseWorktrees(git(['worktree', 'list', '--porcelain', '-z'])).find(
                    (wt) => wt.path === f.lane
                );
                expect(survivor?.locked).toBe(true);
                expect(survivor?.lockReason).toBe(AUTHOR_LOCK_REASON);

                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                expect(existsSync(f.recordPath)).toBe(true);
                const record = readRecordJson(f.recordPath);
                expect(record).toMatchObject({
                    version: 1,
                    detached: true,
                    lockReason: AUTHOR_LOCK_REASON,
                    gitfilePresent: true,
                });
                expect(record.branch).toBeUndefined();

                removeLane(f.lane, f.makePort());
                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it.each(['.agents/worktrees/review-1976', '.agents/worktrees/review/1976'])(
        'preserves and recovers detached review probe under %s',
        { timeout: realGitCaseTimeout(78) },
        (relativePath) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, { relativePath, prNumber: 1976 });

                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                expect(existsSync(f.recordPath)).toBe(true);

                removeLane(f.lane, f.makePort());
                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it.each([
        [
            'PR is OPEN',
            (head: string) => [pullRequest({ number: 5091, state: 'OPEN', headRefOid: head, mergedAt: null })],
            /still active/,
        ],
        [
            'PR is CLOSED without merge',
            (head: string) => [pullRequest({ number: 5091, state: 'CLOSED', headRefOid: head, mergedAt: null })],
            /not merged/,
        ],
        [
            'PR merged into non-main base',
            (head: string) => [pullRequest({ number: 5091, headRefOid: head, baseRefName: 'release/next' })],
            /not proven merged into main/,
        ],
        [
            'PR belongs to foreign repository',
            (head: string) => [pullRequest({ number: 5091, headRefOid: head, headRepository: 'fork/sourdaw' })],
            /foreign/,
        ],
        [
            'PR number mismatches lane PR number',
            (head: string) => [pullRequest({ number: 9999, headRefOid: head })],
            /does not match lane PR #5091/,
        ],
        ['no PR matches head', () => [], /head ownership is unproven/],
    ])(
        're-enforces live merged-to-main PR proof on retry when %s',
        { timeout: realGitCaseTimeout(78) },
        (_label, makePrs, pattern) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git);
                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );

                const prs = makePrs(f.head);
                expect(() =>
                    removeLane(f.lane, f.makePort({ commitPullRequests: () => prs, pullRequests: () => prs }))
                ).toThrow(pattern);
                expect(existsSync(f.lane)).toBe(true);
                expect(existsSync(f.recordPath)).toBe(true);
            });
        }
    );

    it(
        'updates subset digest and failureReason on partial retry failure and recovers after chmod u+w',
        { timeout: realGitCaseTimeout(82) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, { withNodeModules: true });
                const lockedDir = join(f.lane, 'dist', 'readonly-dir');
                mkdirSync(lockedDir, { recursive: true });
                writeFileSync(join(lockedDir, 'file.txt'), 'stuck\n');

                expect(() => removeLane(f.lane, f.makePort({ remove: dropRegistrationAndFail(f.adminPath) }))).toThrow(
                    'ENOTEMPTY'
                );
                const initial = readRecordJson(f.recordPath);
                expect(initial.remainderDigest).toMatch(/^[a-f0-9]{64}$/);

                chmodSync(lockedDir, 0o555);
                try {
                    expect(() => removeLane(f.lane, f.makePort())).toThrow();
                    expect(existsSync(f.lane)).toBe(true);
                    expect(existsSync(f.recordPath)).toBe(true);
                    const updated = readRecordJson(f.recordPath);
                    expect(updated.gitfilePresent).toBe(false);
                    expect(updated.remainderDigest).not.toBe(initial.remainderDigest);
                    expect(updated.failureReason).not.toBe('');
                    expect(updated.failureReason).not.toBe(initial.failureReason);
                } finally {
                    chmodSync(lockedDir, 0o755);
                }

                removeLane(f.lane, f.makePort());
                expect(existsSync(f.lane)).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
            });
        }
    );

    it(
        'writes no ownership record when registration survives or folder was already absent',
        { timeout: realGitCaseTimeout(230) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const surviving = setupReviewLane(repo, git, {
                    relativePath: '.agents/review-worktrees/5091-surviving',
                });
                expect(() =>
                    removeLane(
                        surviving.lane,
                        surviving.makePort({
                            remove: () => {
                                throw new Error('transient error');
                            },
                        })
                    )
                ).toThrow('transient error');
                expect(existsSync(surviving.recordPath)).toBe(false);

                const absentUnlocked = setupReviewLane(repo, git, {
                    relativePath: '.agents/review-worktrees/5091-absent-unlocked',
                });
                rmSync(absentUnlocked.lane, { recursive: true, force: true });
                expect(() =>
                    removeLane(
                        absentUnlocked.lane,
                        absentUnlocked.makePort({ remove: dropRegistrationAndFail(absentUnlocked.adminPath) })
                    )
                ).toThrow('worktree ownership is unknown');
                expect(existsSync(absentUnlocked.recordPath)).toBe(false);

                const absentLocked = setupReviewLane(repo, git, {
                    relativePath: '.agents/review-worktrees/5091-absent-locked',
                    locked: true,
                    lockReason: AUTHOR_LOCK_REASON,
                });
                rmSync(absentLocked.lane, { recursive: true, force: true });
                expect(() =>
                    removeLane(
                        absentLocked.lane,
                        absentLocked.makePort({ remove: dropRegistrationAndFail(absentLocked.adminPath) })
                    )
                ).toThrow('ENOTEMPTY');
                expect(existsSync(absentLocked.recordPath)).toBe(false);
            });
        }
    );

    it.each(['.agents/review-worktrees/unowned', '.agents/worktrees/review-9999'])(
        'refuses foreign unregistered review directory %s with no record',
        { timeout: realGitCaseTimeout(5) },
        (relativePath) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const foreign = join(repo, relativePath);
                mkdirSync(foreign, { recursive: true });
                const resolved = realpathSync(foreign);
                const realShell = fixtureGitShell(repo);
                expect(() =>
                    removeLane(resolved, {
                        ...shellPort(realShell, repo),
                        fetch: () => undefined,
                        repository: () => 'jcosta33/sourdaw',
                        currentDirectory: () => repo,
                        active: () => false,
                    })
                ).toThrow(`${resolved} is not a registered worktree`);
                expect(existsSync(resolved)).toBe(true);
                expect(git(['worktree', 'list', '--porcelain', '-z'])).not.toContain(resolved);
            });
        }
    );

    it(
        'refuses a foreign-locked detached review probe without recording ownership',
        { timeout: realGitCaseTimeout(9) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, { locked: true, lockReason: 'foreign' });

                expect(() => removeLane(f.lane, f.makePort())).toThrow('worktree is locked or shared');
                expect(existsSync(f.recordPath)).toBe(false);
                expect(existsSync(f.lane)).toBe(true);
            });
        }
    );

    it(
        'refuses capture and retry through a symlinked .agents/review-worktrees root',
        { timeout: realGitCaseTimeout(15) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const outsideParent = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-review-link-root-')));
                try {
                    const linkRoot = join(repo, '.agents/review-worktrees');
                    mkdirSync(join(repo, '.agents'), { recursive: true });
                    symlinkSync(outsideParent, linkRoot, 'dir');
                    const realTarget = join(outsideParent, '5091-probe');
                    const head = git(['rev-parse', 'HEAD']);
                    git(['worktree', 'add', '--detach', realTarget, head]);
                    const resolvedRealTarget = realpathSync(realTarget);
                    const realShell = fixtureGitShell(repo);
                    const ownership = shellPort(realShell, repo).ownership!;
                    expect(
                        ownership.capture(resolvedRealTarget, { head, detached: true }, 'jcosta33/sourdaw')
                    ).toBeUndefined();
                    expect(
                        ownership.capture(join(linkRoot, '5091-probe'), { head, detached: true }, 'jcosta33/sourdaw')
                    ).toBeUndefined();

                    const dotGit = readFileSync(join(resolvedRealTarget, '.git'), 'utf8').trim();
                    const adminPath = realpathSync(resolve(resolvedRealTarget, dotGit.slice('gitdir: '.length)));
                    const stat = statSync(resolvedRealTarget);
                    rmSync(adminPath, { recursive: true, force: true });
                    const linkedTarget = join(linkRoot, '5091-probe');
                    const craftedRecord = {
                        version: 1 as const,
                        repository: 'jcosta33/sourdaw',
                        primaryRoot: repo,
                        path: linkedTarget,
                        head,
                        detached: true as const,
                        directory: { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs },
                        administrationPath: adminPath,
                        gitfileContent: dotGit,
                        gitfilePresent: true,
                        remainderDigest: 'a'.repeat(64),
                        recordedAt: new Date().toISOString(),
                        failureReason: 'ENOTEMPTY',
                    };
                    const recordFile = ownershipRecordPathFor(repo, linkedTarget);
                    mkdirSync(join(recordFile, '..'), { recursive: true });
                    writeFileSync(recordFile, JSON.stringify(craftedRecord));

                    const mergedPr = pullRequest({ number: 5091, headRefOid: head });
                    const port: LaneRemovalPort = {
                        ...shellPort(realShell, repo),
                        fetch: () => undefined,
                        repository: () => 'jcosta33/sourdaw',
                        currentDirectory: () => repo,
                        active: () => false,
                        remoteHead: () => undefined,
                        commitPullRequests: () => [mergedPr],
                        pullRequests: () => [mergedPr],
                    };
                    expect(() => removeLane(linkedTarget, port)).toThrow(LaneSafetyRefusal);
                    expect(existsSync(resolvedRealTarget)).toBe(true);

                    const realRecordFile = ownershipRecordPathFor(repo, resolvedRealTarget);
                    writeFileSync(realRecordFile, JSON.stringify({ ...craftedRecord, path: resolvedRealTarget }));
                    let realTargetError: unknown;
                    try {
                        removeLane(resolvedRealTarget, port);
                    } catch (error) {
                        realTargetError = error;
                    }
                    expect(realTargetError).toBeInstanceOf(LaneSafetyRefusal);
                    expect(realTargetError instanceof Error ? realTargetError.message : '').toMatch(
                        /not a valid managed lane remainder/
                    );
                    expect(existsSync(resolvedRealTarget)).toBe(true);
                } finally {
                    rmSync(outsideParent, { recursive: true, force: true });
                }
            });
        }
    );

    it.each([
        'recreated directory',
        'symlink target',
        'modified tracked file',
        'new untracked file',
        'new .env file',
        '.git added when gitfilePresent is false',
        '.git modified when gitfilePresent is true',
        '.git removed when gitfilePresent is true',
        'nested .git entry',
        'active process',
        'currentDirectory inside remainder',
    ])(
        'refuses tampered detached review remainder (%s) without deleting directory',
        { timeout: realGitCaseTimeout(78) },
        (kind) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const dropGitfile = kind === '.git added when gitfilePresent is false';
                const f = setupReviewLane(repo, git, { withNodeModules: true });
                expect(() =>
                    removeLane(
                        f.lane,
                        f.makePort({
                            remove: () => {
                                rmSync(f.adminPath, { recursive: true, force: true });
                                if (dropGitfile) {
                                    rmSync(join(f.lane, '.git'), { force: true });
                                }
                                throw new Error('ENOTEMPTY');
                            },
                        })
                    )
                ).toThrow('ENOTEMPTY');

                const decoy = join(repo, 'decoy');
                mkdirSync(decoy, { recursive: true });
                let portOverrides: Partial<LaneRemovalPort> = {};

                if (kind === 'recreated directory') {
                    const backup = join(repo, 'backup-review');
                    execFileSync('cp', ['-a', f.lane, backup]);
                    rmSync(f.lane, { recursive: true, force: true });
                    execFileSync('mv', [backup, f.lane]);
                } else if (kind === 'symlink target') {
                    const moved = join(repo, 'moved-review');
                    execFileSync('mv', [f.lane, moved]);
                    symlinkSync(decoy, f.lane, 'dir');
                } else if (kind === 'modified tracked file') {
                    const tracked = join(f.lane, 'tracked.txt');
                    const stat = statSync(tracked);
                    writeFileSync(tracked, 'FIXTURE\n');
                    utimesSync(tracked, stat.atime, stat.mtime);
                } else if (kind === 'new untracked file') {
                    writeFileSync(join(f.lane, 'extra.txt'), 'keep\n');
                } else if (kind === 'new .env file') {
                    writeFileSync(join(f.lane, '.env'), 'SECRET_VALUE=1\n');
                } else if (kind === '.git added when gitfilePresent is false') {
                    writeFileSync(join(f.lane, '.git'), `gitdir: ${f.adminPath}\n`);
                } else if (kind === '.git modified when gitfilePresent is true') {
                    writeFileSync(join(f.lane, '.git'), `gitdir: ${decoy}\n`);
                } else if (kind === '.git removed when gitfilePresent is true') {
                    rmSync(join(f.lane, '.git'), { force: true });
                } else if (kind === 'nested .git entry') {
                    mkdirSync(join(f.lane, 'sub', '.git'), { recursive: true });
                } else if (kind === 'active process') {
                    portOverrides = { active: () => true };
                } else if (kind === 'currentDirectory inside remainder') {
                    portOverrides = { currentDirectory: () => f.lane };
                }

                expect(() => removeLane(f.lane, f.makePort(portOverrides))).toThrow(LaneSafetyRefusal);
                expect(existsSync(f.lane)).toBe(true);
                expect(readdirSync(decoy)).toEqual([]);
            });
        }
    );

    it.each([
        ['detached true with branch string', /failed-removal ownership record is invalid/],
        ['detached true with branch null', /failed-removal ownership record is invalid/],
        ['detached true with customLaneId', /failed-removal ownership record is invalid/],
        ['detached true with foreign lockReason', /failed-removal ownership record is invalid/],
        ['detached true targeting .agents/worktrees/feature', /not a valid managed lane remainder/],
        ['detached true targeting .agents/review-worktrees/nested/probe', /not a valid managed lane remainder/],
        ['detached false targeting .agents/review-worktrees/5091-probe', /not a valid managed lane remainder/],
    ])(
        'refuses tampered ownership record (%s) without deleting directory',
        { timeout: realGitCaseTimeout(9) },
        (kind, expectedReason) => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                let relativePath = '.agents/review-worktrees/5091-probe';
                if (kind === 'detached true targeting .agents/worktrees/feature') {
                    relativePath = '.agents/worktrees/feature';
                } else if (kind === 'detached true targeting .agents/review-worktrees/nested/probe') {
                    relativePath = '.agents/review-worktrees/nested/probe';
                }
                const head = git(['rev-parse', 'HEAD']);
                const lanePath = join(repo, relativePath);
                mkdirSync(join(lanePath, '..'), { recursive: true });
                git(['worktree', 'add', '--detach', lanePath, head]);
                const resolvedLane = realpathSync(lanePath);
                const dotGit = readFileSync(join(resolvedLane, '.git'), 'utf8').trim();
                const adminPath = realpathSync(resolve(resolvedLane, dotGit.slice('gitdir: '.length)));
                const stat = statSync(resolvedLane);
                rmSync(adminPath, { recursive: true, force: true });

                const baseRecord: Record<string, unknown> = {
                    version: 1,
                    repository: 'jcosta33/sourdaw',
                    primaryRoot: repo,
                    path: resolvedLane,
                    head,
                    detached: true,
                    directory: { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs },
                    administrationPath: adminPath,
                    gitfileContent: dotGit,
                    gitfilePresent: true,
                    remainderDigest: 'a'.repeat(64),
                    recordedAt: new Date().toISOString(),
                    failureReason: 'ENOTEMPTY',
                };
                if (kind === 'detached true with branch string') {
                    baseRecord.branch = 'feat/x';
                } else if (kind === 'detached true with branch null') {
                    baseRecord.branch = null;
                } else if (kind === 'detached true with customLaneId') {
                    baseRecord.customLaneId = 'custom-11111111-1111-4111-8111-111111111111';
                } else if (kind === 'detached true with foreign lockReason') {
                    baseRecord.lockReason = 'foreign';
                } else if (kind === 'detached false targeting .agents/review-worktrees/5091-probe') {
                    baseRecord.detached = false;
                    baseRecord.branch = 'feat/x';
                    baseRecord.lockReason = AUTHOR_LOCK_REASON;
                }

                const recordFile = ownershipRecordPathFor(repo, resolvedLane);
                mkdirSync(join(recordFile, '..'), { recursive: true });
                writeFileSync(recordFile, JSON.stringify(baseRecord));

                const realShell = fixtureGitShell(repo);
                const mergedPr = pullRequest({ number: 5091, headRefOid: head });
                const port: LaneRemovalPort = {
                    ...shellPort(realShell, repo),
                    fetch: () => undefined,
                    repository: () => 'jcosta33/sourdaw',
                    currentDirectory: () => repo,
                    active: () => false,
                    remoteHead: () => undefined,
                    commitPullRequests: () => [mergedPr],
                    pullRequests: () => [mergedPr],
                };

                let thrown: unknown;
                try {
                    removeLane(resolvedLane, port);
                } catch (error) {
                    thrown = error;
                }
                expect(thrown).toBeInstanceOf(LaneSafetyRefusal);
                expect(thrown instanceof Error ? thrown.message : '').toMatch(expectedReason);
                expect(existsSync(resolvedLane)).toBe(true);
            });
        }
    );

    it.skipIf(process.platform === 'win32')(
        'treats literal backslash as a filename character in canonical checks and real detached worktree refusal',
        { timeout: realGitCaseTimeout(25) },
        () => {
            expect(isCanonicalReviewLanePath('/repo/.agents/worktrees/review\\arbitrary', '/repo')).toBe(false);
            expect(isCanonicalReviewLanePath('/repo/.agents/worktrees/review-foo\\bar', '/repo')).toBe(true);
            expect(isCanonicalReviewLanePath('/repo/.agents/review-worktrees/a\\b', '/repo')).toBe(true);

            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, {
                    relativePath: '.agents/worktrees/review\\arbitrary',
                    prNumber: 5091,
                });

                expect(() => removeLane(f.lane, f.makePort())).toThrow('worktree ownership is unknown');
                expect(existsSync(f.recordPath)).toBe(false);
                expect(existsSync(f.lane)).toBe(true);
            });
        }
    );

    it(
        'does not preserve ownership when pre-remove validation fails after unlock and registration drops',
        { timeout: realGitCaseTimeout(46) },
        () => {
            withGitFixture(({ repository, git }) => {
                const repo = realpathSync(repository);
                const f = setupReviewLane(repo, git, {
                    relativePath: '.agents/review-worktrees/5091-pre-remove-race',
                    prNumber: 5091,
                });
                const baseUnlock = f.makePort().unlock;
                let removeCalled = false;

                let thrown: unknown;
                try {
                    removeLane(
                        f.lane,
                        f.makePort({
                            unlock: (path) => {
                                baseUnlock(path);
                                writeFileSync(join(f.lane, 'new-user-work.txt'), 'keep me\n');
                                rmSync(f.adminPath, { recursive: true, force: true });
                            },
                            remove: () => {
                                removeCalled = true;
                                throw new Error('should not be called');
                            },
                        })
                    );
                } catch (error) {
                    thrown = error;
                }

                expect(thrown).toBeInstanceOf(LaneSafetyRefusal);
                expect(thrown instanceof Error ? thrown.message : '').toBe('worktree identity changed during removal');
                expect(removeCalled).toBe(false);
                expect(existsSync(f.recordPath)).toBe(false);
                expect(readFileSync(join(f.lane, 'new-user-work.txt'), 'utf8')).toBe('keep me\n');
            });
        }
    );
});

describe('real-Git fixture isolation and timeout contract (#5697)', () => {
    it(
        'isolates Git config and creates commits without writing repo-local identity',
        { timeout: realGitCaseTimeout(10) },
        () => {
            withGitFixture(({ repository, git }) => {
                withTempDirectory('sourdaw-git-fake-home-', (fakeHome) => {
                    const fakeXdg = join(fakeHome, '.config');
                    mkdirSync(join(fakeXdg, 'git'), { recursive: true });
                    writeFileSync(join(fakeHome, '.gitconfig'), '[commit]\n\tgpgsign = true\n');
                    writeFileSync(join(fakeXdg, 'git', 'config'), '[commit]\n\tgpgsign = true\n');

                    const isolatedEnv = fixtureGitEnv({ HOME: fakeHome, XDG_CONFIG_HOME: fakeXdg });
                    const unisolatedEnv: NodeJS.ProcessEnv = Object.fromEntries(
                        Object.entries(isolatedEnv).filter(([key]) => key !== 'GIT_CONFIG_GLOBAL')
                    );

                    const canary = spawnSync('git', ['config', '--get', 'commit.gpgsign'], {
                        cwd: repository,
                        env: unisolatedEnv,
                        encoding: 'utf8',
                        timeout: FIXTURE_GIT_CHILD_TIMEOUT_MS,
                    });
                    expect(canary.error).toBeUndefined();
                    expect(canary.status).toBe(0);
                    expect(canary.stdout.trim()).toBe('true');

                    const expectUnsetConfig = (args: string[]) => {
                        const result = spawnSync('git', args, {
                            cwd: repository,
                            env: isolatedEnv,
                            encoding: 'utf8',
                            timeout: FIXTURE_GIT_CHILD_TIMEOUT_MS,
                        });
                        expect(result.error).toBeUndefined();
                        expect(result.status).toBe(1);
                    };

                    expectUnsetConfig(['config', '--get', 'commit.gpgsign']);
                    expectUnsetConfig(['config', '--local', '--get', 'user.name']);
                    expectUnsetConfig(['config', '--local', '--get', 'user.email']);
                    expect(git(['config', '--get', 'maintenance.auto'])).toBe('false');
                    expect(git(['config', '--get', 'gc.auto'])).toBe('0');
                    expect(git(['log', '-1', '--format=%an <%ae>'])).toBe('Fixture <fixture@example.com>');
                });
            });
        }
    );

    it(
        'rejects a child timeout error when a fixture Git command exceeds its per-child timeout',
        { timeout: realGitCaseTimeout(1, 50) },
        () => {
            withTempDirectory('sourdaw-git-timeout-', (repository) => {
                let thrown: unknown;
                try {
                    runFixtureGit(['-c', 'alias.slow=!sleep 1', 'slow'], { cwd: repository, timeoutMs: 50 });
                } catch (error) {
                    thrown = error;
                }

                expect(thrown).toBeInstanceOf(Error);
                expect((thrown as NodeJS.ErrnoException).code).toBe('ETIMEDOUT');
            });
        }
    );
});
