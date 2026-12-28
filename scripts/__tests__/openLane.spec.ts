import { execFileSync, spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { cleanupCandidate, cleanupLanes, readCleanupRecords } from '../cleanupLanes.ts';
import { githubAuthorizationGitEnv } from '../githubAppIdentity.ts';
import {
    laneDirectoryName,
    openLane,
    parseOpenLaneArgs,
    runAuthorIdentityStamp,
    runCli,
    shellCli,
    shellPort,
    type OpenLaneCli,
    type OpenLanePort,
} from '../openLane.ts';
import { guardFailureReceiptPath, laneBranchName } from '../prContract.ts';
import { pruneTarget, shellPort as pruneShellPort } from '../pruneLane.ts';
import { parseWorktrees, shellPort as removalShellPort, strandLane } from '../removeLane.ts';
import { detectAuthorLane, writeGuardFailureReceipt, type DetectedLane } from '../resourceGuard.ts';
import { runSharedConfigWrite } from '../sharedGitConfig.ts';
import { readLaneStack, writeLaneStack } from '../stackedLanes.ts';

import { relativeImportClosure } from './fixtures/relativeImportClosure.ts';

const EXPECTED_FIRST_INSTALL_LINE =
    'install dependencies before pnpm scripts: node scripts/resourceGuard.ts --profile focused -- pnpm install --offline --frozen-lockfile';

/**
 * `lane:open` is the one delivery script that must never touch GitHub: it runs before the issue
 * exists and before any credential is minted. Two separate claims back that, and each needs its
 * own proof.
 *
 * The first claim is narrow: `openLane`'s own body only ever calls the methods on its injected
 * `OpenLanePort` — it holds no other route out. Driving it through `runCli` with a port built
 * entirely of fakes (`fakeCli`/`fakePort`) proves exactly that, and nothing broader: a fake port
 * cannot demonstrate that the *real* port stays offline, because the fake never reaches
 * `child_process` in the first place, guard or no guard.
 *
 * The second claim is the one that actually matters for the shipped binary: the real default
 * `shellCli` — `verifyTrustedBlob` and `createPort`, both wired to the real `spawnCapture`/
 * `spawnRun` — never reaches `gh`. That can only be shown by driving `runCli` with the unmodified
 * `shellCli`, which is what `'runCli reaches only git, never gh, when driven with the real default
 * shellCli'` below does. `vi.mock('node:child_process')` is not how that test gets its
 * interception: it does not intercept a module under `scripts/`, and the sibling spec that trusted
 * it to fake `gh` ran the real `gh issue create` and filed a live issue on the public tracker.
 *
 * The interception that does work is this recorder. The transformed imports snapshot each spawn
 * entry off the builtin module object when the module is first imported, so an interceptor
 * installed later is read by nobody — it has to be in place before the imports, which is what
 * `vi.hoisted` is for. What it installs is a permanent dispatcher that passes straight through, and
 * `record` switches it to recording — and throwing on every call — only for the body of one test.
 * That throw is what keeps the real-`shellCli` test safe to run anywhere: it fires before the real
 * `spawnSync` ever executes, so nothing is actually spawned, no worktree is actually created, and
 * the assertion holds regardless of the local repo's relationship to `origin/main`. `afterAll` puts
 * the untouched builtin back, because it is shared with every other spec in this worker.
 */
const { spawnRecorder } = vi.hoisted(() => {
    const apis = ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync'] as const;
    const childProcess = process.getBuiltinModule('node:child_process') as unknown as Record<string, unknown>;
    const originals = apis.map((api) => [api, childProcess[api] as (...args: unknown[]) => unknown] as const);
    let recording: string[] | undefined;
    for (const [api, original] of originals) {
        childProcess[api] = (...args: unknown[]) => {
            if (recording === undefined) {
                return original(...args);
            }
            recording.push(`${api}:${String(args[0])}`);
            throw new Error(`lane:open reached ${api}(${String(args[0])})`);
        };
    }
    return {
        spawnRecorder: {
            record<Result>(body: (spawned: string[]) => Result): Result {
                const spawned: string[] = [];
                recording = spawned;
                try {
                    return body(spawned);
                } finally {
                    recording = undefined;
                }
            },
            restore() {
                for (const [api, original] of originals) {
                    childProcess[api] = original;
                }
            },
        },
    };
});

afterAll(() => {
    spawnRecorder.restore();
});

function fakeCli(port: OpenLanePort): OpenLaneCli {
    return { verifyTrustedBlob: () => undefined, createPort: () => port };
}

function fakePort(exists = false, nodeModulesLinkTarget?: (lanePath: string) => string | undefined) {
    const calls: string[] = [];
    const logs: string[] = [];
    const port: OpenLanePort = {
        primaryRoot: () => '/repo',
        pathExists: () => exists,
        assertUnusedStackNamespace: () => undefined,
        ensureWorktreeParent: (path) => calls.push(`mkdir:${path}`),
        fetchMain: () => calls.push('fetch'),
        worktreeAdd: (path, branch) => calls.push(`add:${path}:${branch}`),
        stampAuthorIdentity: (path) => calls.push(`stamp:${path}`),
        saveAuthorModel: (branch, model) => calls.push(`model:${branch}:${model}`),
        reserveStackBranch: (branch, head) => {
            calls.push(`reserve:${branch}:${head}`);
        },
        nodeModulesLinkTarget: nodeModulesLinkTarget ?? (() => undefined),
        lock: (path) => calls.push(`lock:${path}`),
        guidanceWarning: () => undefined,
        log: (message) => logs.push(message),
    };
    return { port, calls, logs };
}

const scratchRoots: string[] = [];
afterEach(() => {
    for (const root of scratchRoots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function creationFixture(
    beforeRun: (args: string[], git: (...args: string[]) => string) => void = () => undefined,
    parentBranch = 'agent/parent',
    beforeCapture: (args: string[], parentGit: (...args: string[]) => string) => void = () => undefined
) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-stack-open-')));
    scratchRoots.push(root);
    const gitAt = (cwd: string, args: string[]) =>
        execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            env: {
                ...githubAuthorizationGitEnv(),
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_AUTHOR_NAME: 'Fixture',
                GIT_AUTHOR_EMAIL: 'fixture@example.test',
                GIT_COMMITTER_NAME: 'Fixture',
                GIT_COMMITTER_EMAIL: 'fixture@example.test',
            },
        }).trim();
    const git = (...args: string[]) => gitAt(root, args);
    git('init', '-b', 'main');
    writeFileSync(join(root, '.gitignore'), '.agents/worktrees/\n.agents/lane-stacks/\n');
    writeFileSync(join(root, 'AGENTS.md'), 'Root guidance.\n');
    mkdirSync(join(root, 'module'));
    writeFileSync(join(root, 'module', 'AGENTS.md'), 'Module guidance.\n');
    mkdirSync(join(root, '.agents', 'skills', 'example'), { recursive: true });
    writeFileSync(join(root, '.agents', 'skills', 'example', 'SKILL.md'), 'Skill guidance.\n');
    git('add', '.');
    git('commit', '-m', 'chore: base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const parentPath = join(root, '.agents', 'worktrees', 'parent');
    git('worktree', 'add', '-b', parentBranch, parentPath);
    writeFileSync(join(parentPath, 'parent'), 'parent\n');
    gitAt(parentPath, ['add', '.']);
    gitAt(parentPath, ['commit', '-m', 'feat: parent']);
    git('worktree', 'lock', '--reason', 'active:sourdaw-author', parentPath);
    const head = gitAt(parentPath, ['rev-parse', 'HEAD']);
    const writes: string[][] = [];
    const port = shellPort(
        (_command, args, options) => {
            beforeCapture(args, (...parentArgs) => gitAt(parentPath, parentArgs));
            return gitAt(options?.cwd ?? root, args);
        },
        (_command, args, options) => {
            writes.push(args);
            beforeRun(args, git);
            if (args[0] !== 'fetch') {
                gitAt(options?.cwd ?? root, args);
            }
        },
        root
    );
    port.log = () => undefined;
    return { root, git, gitAt, parentPath, head, port, writes };
}

describe('guard lane detection with inherited Git configuration', () => {
    it('identifies the real author lane despite redirected Git', () => {
        const f = creationFixture();
        vi.stubEnv('GIT_DIR', join(f.root, 'wrong'));
        vi.stubEnv('GIT_CONFIG_COUNT', '1');
        vi.stubEnv('GIT_CONFIG_KEY_0', 'credential.helper');
        vi.stubEnv('GIT_CONFIG_VALUE_0', '!false');
        try {
            expect(detectAuthorLane(f.parentPath)).toMatchObject({
                primaryRoot: f.root,
                branch: 'agent/parent',
                headSha: f.head,
                worktreePath: f.parentPath,
            });
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe('explicit lane checkout paths', () => {
    function externalWorkspace(): string {
        // Guard redirects TMPDIR to its own checkout. Exercise the external path outside it.
        const systemTemporaryDirectory = process.platform === 'win32' ? tmpdir() : '/tmp';
        const workspace = realpathSync(mkdtempSync(join(systemTemporaryDirectory, 'sourdaw-custom-lanes-')));
        scratchRoots.push(workspace);
        return workspace;
    }

    it('opens two registered lanes with the same basename and distinct guard identities', () => {
        const fixture = creationFixture();
        const external = externalWorkspace();
        const first = join(external, 'first', 'sourdaw');
        const second = join(external, 'second', 'sourdaw');
        const cli = fakeCli(fixture.port);

        for (const [slug, path] of [
            ['first', first],
            ['second', second],
        ] as const) {
            expect(runCli([slug, '--type', 'fix', '--model', 'glm-5.3', '--path', path], cli)).toBe(0);
        }

        const lanes = parseWorktrees(fixture.git('worktree', 'list', '--porcelain', '-z'));
        for (const [path, branch] of [
            [first, 'fix/first'],
            [second, 'fix/second'],
        ] as const) {
            const worktree = lanes.find((lane) => lane.path === path);
            if (worktree === undefined) {
                throw new Error(`lane missing from Git's worktree registry: ${path}`);
            }
            expect(worktree).toMatchObject({ branch, lockReason: 'active:sourdaw-author' });
            expect(cleanupCandidate(fixture.root, worktree)).toBe(true);
            expect(fixture.gitAt(path, ['config', '--worktree', 'commit.gpgsign'])).toBe('false');
        }
        const firstGuard = detectAuthorLane(first);
        const secondGuard = detectAuthorLane(second);
        expect(firstGuard).toMatchObject({ worktreePath: first, primaryRoot: fixture.root, branch: 'fix/first' });
        expect(secondGuard).toMatchObject({ worktreePath: second, primaryRoot: fixture.root, branch: 'fix/second' });
        expect(firstGuard?.laneName).not.toBe(secondGuard?.laneName);
    });

    function recordGuardFailure(lane: DetectedLane): string {
        writeGuardFailureReceipt(lane.primaryRoot, {
            version: 1,
            lane: lane.laneName,
            branch: lane.branch,
            headSha: lane.headSha,
            cwd: lane.worktreePath,
            failedAt: '2026-11-24T00:00:00Z',
            reason: 'memory',
            command: 'pnpm',
            args: ['test:run', 'fixture.spec.ts'],
            profile: 'focused',
            peakRssBytes: 10,
            maxRssBytes: 5,
            durationMs: 100,
        });
        return guardFailureReceiptPath(lane.primaryRoot, lane.laneName);
    }

    function externalLanes(fixture: ReturnType<typeof creationFixture>) {
        const workspace = externalWorkspace();
        const lanes = ['first', 'second'].map((slug) => {
            const path = join(workspace, slug, 'sourdaw');
            openLane('fix', undefined, slug, 'glm-5.3', fixture.port, undefined, path);
            // Give a head-targeted cleanup a different commit for each same-basename checkout.
            fixture.gitAt(path, ['commit', '--allow-empty', '-m', `fix: ${slug}`]);
            const lane = detectAuthorLane(path);
            if (lane === undefined) {
                throw new Error(`guard did not recognize ${path}`);
            }
            return lane;
        });
        return { first: lanes[0]!, second: lanes[1]!, workspace };
    }

    function localRemovalPort(fixture: ReturnType<typeof creationFixture>) {
        const native = removalShellPort(
            {
                capture: (command, args) => {
                    expect(command).toBe('git');
                    return fixture.git(...args);
                },
                run: (command, args) => {
                    expect(command).toBe('git');
                    fixture.git(...args);
                },
            },
            fixture.root
        );
        return {
            ...native,
            fetch: () => {},
            currentDirectory: () => fixture.root,
            active: () => false,
            ignored: () => [],
            pullRequests: () => [],
            remoteHead: () => undefined,
            repository: () => 'jcosta33/sourdaw',
            log: () => {},
        };
    }

    it('retires the targeted external checkout and only its bound receipt, then strands its sibling', () => {
        const fixture = creationFixture();
        const { first, second } = externalLanes(fixture);
        const firstReceipt = recordGuardFailure(first);
        const secondReceipt = recordGuardFailure(second);
        const removal = localRemovalPort(fixture);

        const outcomes = cleanupLanes(
            {
                primaryRoot: fixture.root,
                now: () => 1000,
                log: () => {},
                serialize: (operation) => operation(),
                removal: {
                    ...removal,
                    pullRequests: (branch) => {
                        if (branch !== first.branch) {
                            return [];
                        }
                        return [
                            {
                                number: 42,
                                state: 'MERGED',
                                isDraft: false,
                                headRefName: first.branch,
                                headRefOid: first.headSha,
                                headRepository: 'jcosta33/sourdaw',
                                baseRefName: 'main',
                                mergedAt: '2026-11-24T00:00:00Z',
                            },
                        ];
                    },
                },
            },
            first.headSha
        );

        expect(outcomes).toContainEqual(expect.objectContaining({ lane: first.worktreePath, status: 'removed' }));
        expect(readCleanupRecords(fixture.root)).toContainEqual(
            expect.objectContaining({
                identity: expect.objectContaining({ path: first.worktreePath, customLaneId: first.laneName }),
            })
        );
        expect(existsSync(first.worktreePath)).toBe(false);
        expect(existsSync(firstReceipt)).toBe(false);
        expect(existsSync(second.worktreePath)).toBe(true);
        expect(existsSync(secondReceipt)).toBe(true);

        strandLane(second.worktreePath, 'fixture verifies external stranding', removal);
        expect(existsSync(second.worktreePath)).toBe(false);
        expect(existsSync(secondReceipt)).toBe(false);
        expect(fixture.git('rev-parse', `refs/sourdaw/strands/${second.laneName}`)).toBe(second.headSha);
    }, 15_000);

    it('prunes an opted-in external lane, preserving unrelated and replacement worktrees', () => {
        const fixture = creationFixture();
        const { first, second, workspace } = externalLanes(fixture);
        const unrelated = join(workspace, 'unrelated', 'sourdaw');
        fixture.git('worktree', 'add', '-b', 'fix/unrelated', unrelated);
        fixture.git('worktree', 'lock', '--reason', 'active:sourdaw-author', unrelated);
        const port = pruneShellPort({
            capture: (command, args) => {
                expect(command).toBe('git');
                return fixture.git(...args);
            },
        });
        port.currentDirectory = () => fixture.root;
        port.active = () => false;
        port.ignored = () => ['node_modules/'];
        port.log = () => {};
        const buildOutput = (lane: string) => join(lane, 'node_modules', 'build');
        for (const path of [first.worktreePath, second.worktreePath, unrelated]) {
            mkdirSync(join(path, 'node_modules'));
            writeFileSync(buildOutput(path), 'cache');
        }
        port.dirty = () => false;
        expect(detectAuthorLane(unrelated)).toBeUndefined();
        expect(() => pruneTarget(unrelated, port)).toThrow(/not an agent worktree/);
        expect(pruneTarget(first.worktreePath, port)).toEqual(['node_modules/']);
        expect(existsSync(buildOutput(first.worktreePath))).toBe(false);
        expect(existsSync(buildOutput(second.worktreePath))).toBe(true);
        expect(existsSync(buildOutput(unrelated))).toBe(true);

        const admin = fixture.gitAt(first.worktreePath, ['rev-parse', '--absolute-git-dir']);
        const marker = join(admin, 'sourdaw-custom-lane.json');
        const oldBinding = readFileSync(marker);
        fixture.git('worktree', 'unlock', first.worktreePath);
        fixture.git('worktree', 'remove', first.worktreePath);
        fixture.git('worktree', 'add', first.worktreePath, first.branch);
        fixture.git('worktree', 'lock', '--reason', 'active:sourdaw-author', first.worktreePath);
        expect(detectAuthorLane(first.worktreePath)).toBeUndefined();
        const newAdmin = fixture.gitAt(first.worktreePath, ['rev-parse', '--absolute-git-dir']);
        writeFileSync(join(newAdmin, 'sourdaw-custom-lane.json'), oldBinding);
        expect(() => detectAuthorLane(first.worktreePath)).toThrow(/registration does not match/);
        expect(() => pruneTarget(first.worktreePath, port)).toThrow(/registration does not match/);
        expect(existsSync(first.worktreePath)).toBe(true);
    }, 15_000);

    it('keeps default lanes and their existing receipt names when a path is omitted', () => {
        const fixture = creationFixture();
        const lane = join(fixture.root, '.agents', 'worktrees', 'fix--ordinary');
        expect(runCli(['ordinary', '--type', 'fix', '--model', 'glm-5.3'], fakeCli(fixture.port))).toBe(0);
        expect(detectAuthorLane(lane)).toMatchObject({ laneName: 'fix--ordinary', worktreePath: lane });
    });

    it('accepts an unused direct child of the managed worktree directory explicitly', () => {
        const fixture = creationFixture();
        const lane = join(fixture.root, '.agents', 'worktrees', 'chosen');
        expect(runCli(['ordinary', '--type', 'fix', '--model', 'glm-5.3', '--path', lane], fakeCli(fixture.port))).toBe(
            0
        );
        expect(fixture.gitAt(lane, ['branch', '--show-current'])).toBe('fix/ordinary');
    });

    it('refuses relative, occupied and repository-internal targets before any Git write', () => {
        const fixture = creationFixture();
        const external = externalWorkspace();
        const occupied = join(external, 'occupied');
        mkdirSync(occupied);
        const foreign = join(external, 'foreign');
        mkdirSync(foreign);
        fixture.gitAt(foreign, ['init', '-b', 'main']);
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            for (const [path, reason] of [
                ['relative/sourdaw', /absolute/],
                [join(external, 'line\nbreak'), /control characters/],
                [join(external, 'delete\x7Fcharacter'), /control characters/],
                [occupied, /already exists/],
                [fixture.root, /already exists/],
                [join(fixture.root, 'module', 'sourdaw'), /primary checkout/],
                [join(fixture.root, '.git', 'sourdaw'), /primary checkout/],
                [join(fixture.parentPath, 'sourdaw'), /worktree/],
                [join(foreign, 'sourdaw'), /other Git repositories/],
                [join(fixture.root, '.agents', 'worktrees', 'custom-00000000-0000-0000-0000-000000000000'), /reserved/],
            ] as const) {
                expect(
                    runCli(['guarded', '--type', 'fix', '--model', 'glm-5.3', '--path', path], fakeCli(fixture.port))
                ).toBe(1);
                expect(errorLog).toHaveBeenLastCalledWith(expect.stringMatching(reason));
                expect(fixture.writes).toEqual([]);
            }
        } finally {
            errorLog.mockRestore();
        }
    });
});

describe('guidance at lane opening', () => {
    function captureLogs(port: OpenLanePort): string[] {
        const logs: string[] = [];
        port.log = (line) => logs.push(line);
        return logs;
    }

    it('keeps equal guidance quiet despite unrelated committed and local changes', () => {
        const f = creationFixture();
        const logs = captureLogs(f.port);
        f.git('update-ref', 'refs/remotes/origin/main', f.head);
        writeFileSync(join(f.root, 'unrelated.txt'), 'Local work.\n');

        const lane = openLane('fix', undefined, 'quiet', 'glm-5.3', f.port);

        expect(f.git('rev-parse', 'fix/quiet')).toBe(f.head);
        expect(logs).toEqual(['authoring model: glm-5.3', EXPECTED_FIRST_INSTALL_LINE, lane]);
    });

    it('keeps equal CRLF checkouts quiet even though the committed blobs use LF', () => {
        const f = creationFixture();
        const logs = captureLogs(f.port);
        f.git('config', 'core.autocrlf', 'true');
        for (const path of ['AGENTS.md', 'module/AGENTS.md', '.agents/skills/example/SKILL.md']) {
            const file = join(f.root, path);
            writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
        }

        const lane = openLane('fix', undefined, 'crlf', 'glm-5.3', f.port);

        expect(readFileSync(join(lane, 'AGENTS.md'), 'utf8')).toBe('Root guidance.\r\n');
        expect(logs).toEqual(['authoring model: glm-5.3', EXPECTED_FIRST_INSTALL_LINE, lane]);
    });

    it('warns when fetched main has new guidance even with a clean primary', () => {
        const f = creationFixture();
        const logs = captureLogs(f.port);
        const path = '.agents/skills/example/reference notes.md';
        writeFileSync(join(f.parentPath, path), 'Additional private fixture guidance.\n');
        f.gitAt(f.parentPath, ['add', path]);
        f.gitAt(f.parentPath, ['commit', '-m', 'docs: add guidance reference']);
        const head = f.gitAt(f.parentPath, ['rev-parse', 'HEAD']);
        f.git('update-ref', 'refs/remotes/origin/main', head);
        expect(f.git('status', '--porcelain')).toBe('');

        const lane = openLane('fix', 12, 'ahead', 'glm-5.3', f.port);

        expect(logs).toEqual([
            'authoring model: glm-5.3',
            expect.stringContaining(
                `differs from the opened lane at ${JSON.stringify(path)}. Read AGENTS.md and applicable nested AGENTS.md and .agents/skills Markdown at ${head} in ${JSON.stringify(lane)}`
            ),
            'claim the issue before starting work: pnpm issue:claim 12',
            EXPECTED_FIRST_INSTALL_LINE,
            lane,
        ]);
        expect(logs.join('\n')).not.toContain('Additional private fixture guidance.');
    });

    it.each(['modified', 'missing', 'removed from lane'])('warns about %s tracked primary guidance', (change) => {
        const f = creationFixture();
        const logs = captureLogs(f.port);
        const path = 'module/AGENTS.md';
        if (change === 'modified') {
            writeFileSync(join(f.root, path), 'Edited guidance.\n');
            f.git('update-index', '--assume-unchanged', path);
        } else if (change === 'missing') {
            rmSync(join(f.root, path));
        } else {
            f.gitAt(f.parentPath, ['rm', path]);
            f.gitAt(f.parentPath, ['commit', '-m', 'docs: remove module guidance']);
            f.git('update-ref', 'refs/remotes/origin/main', f.gitAt(f.parentPath, ['rev-parse', 'HEAD']));
        }

        const lane = openLane('fix', undefined, 'changed', 'glm-5.3', f.port);

        expect(logs).toContainEqual(expect.stringContaining(`differs from the opened lane at ${JSON.stringify(path)}`));
        expect(logs.at(-1)).toBe(lane);
    });

    it('compares a stacked child to its exact parent head even when origin/main matches the primary', () => {
        const f = creationFixture();
        const logs = captureLogs(f.port);
        const path = 'AGENTS.md';
        writeFileSync(join(f.parentPath, path), 'Parent-specific guidance.\n');
        f.gitAt(f.parentPath, ['add', path]);
        f.gitAt(f.parentPath, ['commit', '-m', 'docs: change guidance in parent']);
        const head = f.gitAt(f.parentPath, ['rev-parse', 'HEAD']);
        expect(f.git('rev-parse', 'origin/main')).toBe(f.git('rev-parse', 'HEAD'));

        const lane = openLane('fix', undefined, 'stacked', 'glm-5.3', f.port, f.parentPath);

        expect(f.gitAt(lane, ['rev-parse', 'HEAD'])).toBe(head);
        expect(logs).toContainEqual(expect.stringContaining(`at ${head} in ${JSON.stringify(lane)}`));
    });

    it.each(['AGENTS.md', 'module'])(
        'advises reading lane guidance without following a primary symlink at %s',
        (path) => {
            const f = creationFixture();
            const logs = captureLogs(f.port);
            const primaryPath = join(f.root, path);
            rmSync(primaryPath, { recursive: true });
            symlinkSync(join(f.parentPath, path), primaryPath);

            const lane = openLane('fix', undefined, 'symlink', 'glm-5.3', f.port);

            expect(logs).toContainEqual(expect.stringContaining('could not compare agent guidance'));
            expect(logs).toContainEqual(expect.stringContaining(`in ${JSON.stringify(lane)}`));
            expect(logs.at(-1)).toBe(lane);
        }
    );
});

describe('real Git stack creation reservation', () => {
    it('leaves an existing foreign branch and its metadata untouched', () => {
        const f = creationFixture();
        const foreign = join(f.root, '.agents', 'worktrees', 'foreign');
        f.git('worktree', 'add', '-b', 'fix/collision', foreign, 'main');
        f.git('worktree', 'lock', '--reason', 'active:sourdaw-author', foreign);
        const config = readFileSync(join(f.root, '.git', 'config'));
        const oldHead = f.git('rev-parse', 'fix/collision');
        expect(() => openLane('fix', undefined, 'collision', 'glm-5.3', f.port, f.parentPath)).toThrow();
        expect(readLaneStack(f.root, 'fix/collision')).toBeUndefined();
        expect(readFileSync(join(f.root, '.git', 'config'))).toEqual(config);
        expect(f.git('rev-parse', 'fix/collision')).toBe(oldHead);
    });

    it.each(['descriptor', 'marker'])('refuses retained %s evidence for ordinary and stacked opens', (kind) => {
        for (const stacked of [false, true]) {
            const f = creationFixture();
            if (kind === 'descriptor') {
                writeLaneStack(f.root, {
                    version: 1,
                    childBranch: 'fix/retired',
                    parentBranch: 'agent/parent',
                    forkHead: f.head,
                    parentHead: f.head,
                });
            } else {
                f.git('config', 'branch.fix/retired.sourdaw-stack-fork', f.head);
            }
            const config = readFileSync(join(f.root, '.git', 'config'));
            const previous = readLaneStack(f.root, 'fix/retired');
            const directory = join(f.root, '.agents', 'lane-stacks');
            const readEvidence = () => {
                if (!existsSync(directory)) {
                    return [];
                }
                return readdirSync(directory).map((file) => readFileSync(join(directory, file)));
            };
            const bytes = readEvidence();
            expect(() =>
                openLane('fix', undefined, 'retired', 'glm-5.3', f.port, stacked ? f.parentPath : undefined)
            ).toThrow(/choose a new slug/);
            expect(f.writes).toEqual([]);
            expect(readFileSync(join(f.root, '.git', 'config'))).toEqual(config);
            expect(readLaneStack(f.root, 'fix/retired')).toEqual(previous);
            expect(readEvidence()).toEqual(bytes);
            expect(
                spawnSync('git', ['rev-parse', '--verify', 'refs/heads/fix/retired'], { cwd: f.root }).status
            ).not.toBe(0);
        }
    });

    it('refuses a branch that appears at reservation without registering it', () => {
        const f = creationFixture((args, git) => {
            if (args[0] === 'branch' && args[1] === 'fix/race') {
                git('branch', 'fix/race', 'main');
            }
        });
        expect(() => openLane('fix', undefined, 'race', 'glm-5.3', f.port, f.parentPath)).toThrow();
        expect(readLaneStack(f.root, 'fix/race')).toBeUndefined();
        expect(f.git('config', '--get', '--default', '', 'branch.fix/race.sourdaw-stack-fork')).toBe('');
        expect(f.git('rev-parse', 'fix/race')).toBe(f.git('rev-parse', 'main'));
    });

    it('reserves then registers then creates the exact locked stack head', () => {
        const f = creationFixture();
        const parentMarker = f.git('config', '--get', '--default', '', 'branch.agent/parent.sourdaw-stack-fork');
        const lane = openLane('fix', undefined, 'child', 'glm-5.3', f.port, f.parentPath);
        expect(f.git('config', '--get', '--default', '', 'branch.fix/child.sourdaw-stack-fork')).toBe(f.head);
        expect(f.git('config', '--get', '--default', '', 'branch.agent/parent.sourdaw-stack-fork')).toBe(parentMarker);
        const reserve = f.writes.findIndex((args) => args[0] === 'branch');
        const marker = f.writes.findIndex((args) => args[0] === 'config');
        const add = f.writes.findIndex((args) => args[0] === 'worktree' && args[1] === 'add');
        expect(reserve).toBeGreaterThanOrEqual(0);
        expect(reserve).toBeLessThan(marker);
        expect(marker).toBeLessThan(add);
        expect(f.writes[add]).toEqual(['worktree', 'add', lane, 'fix/child']);
        expect(f.git('rev-parse', 'fix/child')).toBe(f.head);
        expect(readLaneStack(f.root, 'fix/child')?.forkHead).toBe(f.head);
        const created = f
            .git('worktree', 'list', '--porcelain', '-z')
            .split('\0\0')
            .find((record) => record.startsWith(`worktree ${lane}\0`));
        expect(created).toContain('branch refs/heads/fix/child');
        expect(created).toContain('locked active:sourdaw-author');
    });

    it.each(['save', 'worktree'])('retains an explicit reserved branch after %s failure', (stage) => {
        const f = creationFixture((args) => {
            if (stage === 'worktree' && args[0] === 'worktree' && args[1] === 'add') {
                throw new Error('fixture worktree failure');
            }
        });
        if (stage === 'save') {
            f.port.saveStack = () => {
                throw new Error('fixture save failure');
            };
        }
        expect(() => openLane('fix', undefined, 'partial', 'glm-5.3', f.port, f.parentPath)).toThrow(
            /reserved branch fix\/partial/
        );
        expect(f.git('rev-parse', 'fix/partial')).toBe(f.head);
        expect(existsSync(join(f.root, '.agents', 'worktrees', 'fix--partial'))).toBe(false);
        if (stage === 'worktree') {
            expect(readLaneStack(f.root, 'fix/partial')?.forkHead).toBe(f.head);
        }
    });
});

describe('lane open', () => {
    it('accepts an explicit absolute parent selector without treating it as a slug', () => {
        expect(parseOpenLaneArgs(['child', '--stack-on', '/repo/.agents/worktrees/agent--parent'])).toEqual({
            slug: 'child',
            help: false,
            stackOn: '/repo/.agents/worktrees/agent--parent',
        });
        expect(() => parseOpenLaneArgs(['child', '--stack-on', '../parent'])).toThrow(/absolute/);
    });

    it('records stack intent before creating the child at the exact parent head', () => {
        const { port, calls } = fakePort();
        const head = 'a'.repeat(40);
        port.stackParent = (path, branch) => {
            expect(path).toBe('/repo/parent');
            return { version: 1, childBranch: branch, parentBranch: 'agent/parent', forkHead: head, parentHead: head };
        };
        port.saveStack = () => {
            calls.push('descriptor');
        };
        port.worktreeAdd = (_path, _branch, reservedBranch) => {
            calls.push(`reserved:${reservedBranch}`);
        };
        openLane('fix', undefined, 'child', 'glm-5.3', port, '/repo/parent');
        expect(calls).toContain(`reserve:fix/child:${head}`);
        expect(calls).toContain('model:fix/child:glm-5.3');
        expect(calls.indexOf('descriptor')).toBeLessThan(calls.indexOf('reserved:true'));
        expect(calls.at(-1)).toBe('lock:/repo/.agents/worktrees/fix--child');
    });

    it('refuses parent validation or descriptor persistence failures before creating a child', () => {
        const { port, calls } = fakePort();
        port.stackParent = () => {
            throw new Error('dirty parent');
        };
        expect(() => openLane('fix', undefined, 'child', 'glm-5.3', port, '/repo/parent')).toThrow(/dirty parent/);
        expect(calls.some((call) => call.startsWith('add:'))).toBe(false);
        port.stackParent = (_path, childBranch) => ({
            version: 1,
            childBranch,
            parentBranch: 'agent/parent',
            forkHead: 'a'.repeat(40),
            parentHead: 'a'.repeat(40),
        });
        port.saveStack = () => {
            throw new Error('descriptor write failed');
        };
        expect(() => openLane('fix', undefined, 'child', 'glm-5.3', port, '/repo/parent')).toThrow(
            /descriptor write failed/
        );
        expect(calls.some((call) => call.startsWith('add:'))).toBe(false);
    });

    it('creates a locked worktree from origin/main after fetch', () => {
        const { port, calls, logs } = fakePort();

        const path = openLane('fix', 12, 'work', 'glm-5.3', port);

        expect(path).toBe('/repo/.agents/worktrees/fix-12-work');
        expect(calls.indexOf('fetch')).toBeLessThan(calls.findIndex((call) => call.startsWith('add:')));
        expect(calls).toContain('add:/repo/.agents/worktrees/fix-12-work:fix/12/work');
        expect(calls).toContain('model:fix/12/work:glm-5.3');
        expect(calls).toContain('lock:/repo/.agents/worktrees/fix-12-work');
        expect(logs).toEqual([
            'authoring model: glm-5.3',
            'claim the issue before starting work: pnpm issue:claim 12',
            EXPECTED_FIRST_INSTALL_LINE,
            path,
        ]);
        expect(calls.some((call) => call.includes('gh'))).toBe(false);
    });

    it('prints the guarded direct-Node first-install command before the final path line while keeping path last', () => {
        const { port, logs } = fakePort();
        const path = openLane('fix', 12, 'work', 'glm-5.3', port);
        expect(logs.at(-2)).toBe(
            'install dependencies before pnpm scripts: node scripts/resourceGuard.ts --profile focused -- pnpm install --offline --frozen-lockfile'
        );
        expect(logs.at(-1)).toBe(path);
    });

    it('prints the claim command for an issue lane and stays silent for an issueless lane', () => {
        const issueLane = fakePort();
        openLane('fix', 34, 'beat', 'glm-5.3', issueLane.port);
        const path = issueLane.logs.at(-1);
        expect(path).toBe('/repo/.agents/worktrees/fix-34-beat');
        expect(issueLane.logs).toContain('claim the issue before starting work: pnpm issue:claim 34');

        const issuelessLane = fakePort();
        openLane('fix', undefined, 'cleanup', 'glm-5.3', issuelessLane.port);
        expect(issuelessLane.logs.some((line) => line.includes('issue:claim'))).toBe(false);
    });

    it('uses the provided slug instead of work', () => {
        const { port, calls } = fakePort();

        openLane('fix', 12, 'beat', 'glm-5.3', port);

        expect(calls).toContain('add:/repo/.agents/worktrees/fix-12-beat:fix/12/beat');
    });

    it('creates an issueless lane without an issue segment', () => {
        const { port, calls, logs } = fakePort();

        const path = openLane('fix', undefined, 'cleanup', 'glm-5.3', port);

        expect(path).toBe('/repo/.agents/worktrees/fix--cleanup');
        expect(calls).toContain('add:/repo/.agents/worktrees/fix--cleanup:fix/cleanup');
        expect(calls).toContain('model:fix/cleanup:glm-5.3');
        expect(calls).toContain('lock:/repo/.agents/worktrees/fix--cleanup');
        expect(logs).toEqual(['authoring model: glm-5.3', EXPECTED_FIRST_INSTALL_LINE, path]);
    });

    it('gives an issue lane and an issueless lane different directories', () => {
        expect(laneBranchName('fix', 12, 'beat')).toBe('fix/12/beat');
        expect(laneBranchName('fix', undefined, '12-beat')).toBe('fix/12-beat');
        expect(laneDirectoryName('fix', 12, 'beat')).toBe('fix-12-beat');
        expect(laneDirectoryName('fix', undefined, '12-beat')).toBe('fix--12-beat');
        expect(laneDirectoryName('fix', undefined, '12-beat')).not.toBe(laneDirectoryName('fix', 12, 'beat'));
    });

    it('names the directory after the branch type, so one slug under two types is two lanes', () => {
        expect(laneDirectoryName('docs', undefined, 'five-live-lanes')).toBe('docs--five-live-lanes');
        expect(laneDirectoryName('fix', 5573, 'dont-save-discards-after-load')).toBe(
            'fix-5573-dont-save-discards-after-load'
        );
        expect(laneDirectoryName('feat', undefined, 'beat')).not.toBe(laneDirectoryName('fix', undefined, 'beat'));
    });

    it.each([
        ['feat', undefined, 'beat', 'feat/beat'],
        ['docs', undefined, 'five-live-lanes', 'docs/five-live-lanes'],
        ['fix', 5573, 'dont-save-discards-after-load', 'fix/5573/dont-save-discards-after-load'],
        ['refactor', 12, 'beat', 'refactor/12/beat'],
        ['ci', undefined, 'gate', 'ci/gate'],
    ] as const)('opens a %s lane for issue %s and slug %s on %s, never under agent/', (type, issue, slug, branch) => {
        const { port, calls } = fakePort();

        openLane(type, issue, slug, 'glm-5.3', port);

        const add = calls.find((call) => call.startsWith('add:'));
        expect(add?.endsWith(`:${branch}`)).toBe(true);
        expect(calls).toContain(`model:${branch}:glm-5.3`);
        expect(calls.some((call) => call.includes('agent/'))).toBe(false);
    });

    /**
     * The recorder is worth nothing unless it intercepts, and a guard that quietly stopped
     * intercepting is the exact defect this one replaces. So it proves itself against a deliberate
     * benign spawn before the offline claim below is allowed to rest on it.
     */
    it('records a spawn, so the offline claim is able to fail', () => {
        const spawned = spawnRecorder.record((recorded) => {
            expect(() => spawnSync('echo', ['probe'])).toThrow(/lane:open reached spawnSync\(echo\)/);
            return recorded;
        });

        expect(spawned).toEqual(['spawnSync:echo']);
    });

    /**
     * This proves only that `openLane`'s own body reaches no child process independently of its
     * port: `fakeCli` replaces both `verifyTrustedBlob` and `createPort`, so nothing here exercises
     * the real `shellCli` — see the real-wiring test below for that claim.
     */
    it("openLane's own body reaches no child process, independent of what its port does", () => {
        const { port, calls, logs } = fakePort();

        // `runCli` reports a spawn that threw as exit 1, so the recording is asserted first: it
        // names the command that got out, where the exit code only says something went wrong.
        // Mixed-case argv is deliberate: the exact normalized echo and ledger entry catch a runCli
        // that hands raw argv to openLane instead of the parser's normalized token.
        let code = -1;
        const spawned = spawnRecorder.record((recorded) => {
            code = runCli(['cleanup', '--type', 'fix', '--model', 'GLM-5.3-Flash'], fakeCli(port), '/repo');
            return recorded;
        });

        expect(spawned).toEqual([]);
        expect(code).toBe(0);
        expect(calls).toEqual([
            'mkdir:/repo/.agents/worktrees/fix--cleanup',
            'fetch',
            'add:/repo/.agents/worktrees/fix--cleanup:fix/cleanup',
            'stamp:/repo/.agents/worktrees/fix--cleanup',
            'model:fix/cleanup:glm-5.3-flash',
            'lock:/repo/.agents/worktrees/fix--cleanup',
        ]);
        expect(logs).toEqual([
            'authoring model: glm-5.3-flash',
            EXPECTED_FIRST_INSTALL_LINE,
            '/repo/.agents/worktrees/fix--cleanup',
        ]);
    });

    /**
     * This is the claim that actually matters for the shipped binary: driven with the unmodified
     * default `shellCli` (real `verifyTrustedBlob`, real `createPort`, both wired to the real
     * `spawnCapture`/`spawnRun`), `runCli` never asks for `gh`. The recorder throws on the first
     * real `spawnSync` call — the `git rev-parse` revision probe inside `verifyTrustedBlob` — before
     * it can actually execute, so nothing is truly spawned and no worktree is created; the throw
     * propagates, so `runCli` reports exit 1. Every command attempted is named `git`; the assertion
     * holds independent of the local working tree's relationship to `origin/main`, because the
     * interceptor stops the call before it truly runs.
     */
    it('runCli reaches only git, never gh, when driven with the real default shellCli', () => {
        let code = -1;
        const spawned = spawnRecorder.record((recorded) => {
            code = runCli(['cleanup', '--type', 'fix', '--model', 'glm-5.3'], shellCli, process.cwd());
            return recorded;
        });

        expect(spawned).not.toEqual([]);
        expect(spawned.every((call) => call.startsWith('spawnSync:git'))).toBe(true);
        expect(spawned.some((call) => call.includes('gh'))).toBe(false);
        expect(code).toBe(1);
    });

    it('opens and locks a real lane with inherited Git redirection', () => {
        const f = creationFixture();
        const repositoryRoot = join(import.meta.dirname, '..', '..');
        for (const path of relativeImportClosure(repositoryRoot, 'scripts/openLane.ts')) {
            mkdirSync(join(f.root, path, '..'), { recursive: true });
            writeFileSync(join(f.root, path), readFileSync(join(repositoryRoot, path)));
        }
        f.git('add', 'scripts');
        f.git('commit', '-m', 'test: pin lane-open sources');
        f.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        f.git('remote', 'add', 'origin', f.root);
        writeFileSync(join(f.root, 'advanced'), 'advanced\n');
        f.git('add', 'advanced');
        f.git('commit', '-m', 'test: advance main');
        const env = {
            ...githubAuthorizationGitEnv(),
            GIT_DIR: join(f.root, 'wrong'),
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'credential.helper',
            GIT_CONFIG_VALUE_0: '!false',
        };
        const workspace = realpathSync(
            mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'sourdaw-native-lane-'))
        );
        scratchRoots.push(workspace);
        const lane = join(workspace, 'sourdaw');
        execFileSync(
            process.execPath,
            [
                join(f.root, 'scripts', 'openLane.ts'),
                'isolation',
                '--type',
                'feat',
                '--model',
                'gpt-6.1-terra',
                '--path',
                lane,
            ],
            { cwd: f.root, env, encoding: 'utf8', stdio: 'pipe' }
        );
        expect(f.gitAt(lane, ['rev-parse', 'HEAD'])).toBe(f.git('rev-parse', 'main'));
        const record = f
            .git('worktree', 'list', '--porcelain')
            .split('\n\n')
            .find((entry) => entry.startsWith(`worktree ${lane}\n`));
        expect(record).toContain('branch refs/heads/feat/isolation');
        expect(f.git('config', 'branch.feat/isolation.sourdaw-author-model')).toBe('gpt-6.1-terra');
        expect(detectAuthorLane(lane)).toMatchObject({
            worktreePath: lane,
            primaryRoot: f.root,
            branch: 'feat/isolation',
        });
        expect(record).toContain('locked active:sourdaw-author');
        expect(f.gitAt(lane, ['config', 'user.name'])).toBe('hplovecraft208[bot]');
    });

    it.each(['missing', 'mutated'])('refuses a %s transitive import in the lane-open closure', (kind) => {
        const f = creationFixture();
        const repositoryRoot = join(import.meta.dirname, '..', '..');
        const closure = relativeImportClosure(repositoryRoot, 'scripts/openLane.ts');
        expect(closure).toContain('scripts/laneStackForkMarkers.ts');
        mkdirSync(join(f.root, 'scripts'));
        for (const path of closure) {
            writeFileSync(join(f.root, path), readFileSync(join(repositoryRoot, path)));
        }
        f.git('add', 'scripts');
        f.git('commit', '-m', 'test: pin lane-open sources');
        f.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        const verify = () =>
            execFileSync(
                process.execPath,
                [
                    '--input-type=module',
                    '--eval',
                    `import { shellCli } from ${JSON.stringify(join(import.meta.dirname, '..', 'openLane.ts'))}; shellCli.verifyTrustedBlob(process.argv[1]);`,
                    f.root,
                ],
                {
                    encoding: 'utf8',
                    stdio: 'pipe',
                    env: {
                        ...githubAuthorizationGitEnv(),
                        GIT_DIR: join(f.root, 'wrong'),
                        GIT_CONFIG_COUNT: '1',
                        GIT_CONFIG_KEY_0: 'credential.helper',
                        GIT_CONFIG_VALUE_0: '!false',
                    },
                }
            );
        expect(verify).not.toThrow();

        const path = 'scripts/laneStackForkMarkers.ts';
        if (kind === 'missing') {
            f.git('rm', path);
        } else {
            writeFileSync(join(f.root, path), 'export {};\n');
            f.git('add', path);
        }
        f.git('commit', '-m', 'test: change pinned marker reader');
        f.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
        const refusal =
            kind === 'missing'
                ? 'scripts/laneStackForkMarkers.ts has no blob on origin/main; refusing to run an unverifiable copy'
                : 'scripts/laneStackForkMarkers.ts does not match origin/main; refusing to run a mutated copy';
        expect(verify).toThrow(refusal);
    });

    /**
     * `openLane` only ever sees the port's method names, so no assertion on it can tell a `git`
     * from a `gh`. The commands themselves are built in `shellPort`, and driving that with fake
     * process runners is what puts the argv that would actually leave the process under assertion.
     */
    it('builds git commands only, never gh', () => {
        const commands: string[][] = [];
        const record = (command: string, args: string[]) => {
            commands.push([command, ...args]);
        };
        const capture = (command: string, args: string[]) => {
            record(command, args);
            return `${process.cwd()}/.git`;
        };
        const run = (command: string, args: string[]) => {
            record(command, args);
        };

        const spawned = spawnRecorder.record((recorded) => {
            const port = shellPort(capture, run, process.cwd());
            port.fetchMain();
            port.worktreeAdd('/repo/.agents/worktrees/fix--cleanup', 'fix/cleanup');
            port.lock('/repo/.agents/worktrees/fix--cleanup');
            return recorded;
        });

        expect(spawned).toEqual([]);
        expect(commands.every(([command]) => command === 'git')).toBe(true);
        expect(commands).toContainEqual(['git', 'fetch', '--no-tags', 'origin', 'main']);
        expect(commands).toContainEqual([
            'git',
            'worktree',
            'add',
            '--no-track',
            '-b',
            'fix/cleanup',
            '/repo/.agents/worktrees/fix--cleanup',
            'origin/main',
        ]);
        expect(commands).toContainEqual([
            'git',
            'worktree',
            'lock',
            '--reason',
            'active:sourdaw-author',
            '/repo/.agents/worktrees/fix--cleanup',
        ]);
    });

    it('fetches origin main without auto-following an annotated tag on the remote commit', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-open-no-tags-')));
        scratchRoots.push(root);
        const remote = join(root, 'remote.git');
        const writer = join(root, 'writer');
        const primary = join(root, 'primary');
        const env = {
            ...githubAuthorizationGitEnv(),
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_AUTHOR_NAME: 'Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.test',
            GIT_COMMITTER_NAME: 'Fixture',
            GIT_COMMITTER_EMAIL: 'fixture@example.test',
        };
        const gitAt = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

        execFileSync('git', ['init', '--bare', remote], { cwd: root, env, encoding: 'utf8' });
        gitAt(root, ['clone', remote, writer]);
        gitAt(writer, ['checkout', '-b', 'main']);
        writeFileSync(join(writer, 'base.txt'), 'base\n');
        gitAt(writer, ['add', 'base.txt']);
        gitAt(writer, ['commit', '-m', 'chore: base']);
        gitAt(writer, ['push', '-u', 'origin', 'main']);
        gitAt(root, ['clone', remote, primary]);

        writeFileSync(join(writer, 'next.txt'), 'next\n');
        gitAt(writer, ['add', 'next.txt']);
        gitAt(writer, ['commit', '-m', 'chore: next']);
        const nextMain = gitAt(writer, ['rev-parse', 'HEAD']);
        gitAt(writer, ['tag', '-a', 'v-next', '-m', 'annotated next']);
        const tagSha = gitAt(writer, ['rev-parse', 'refs/tags/v-next']);
        gitAt(writer, ['push', 'origin', 'main', 'refs/tags/v-next']);
        expect(spawnSync('git', ['cat-file', '-e', tagSha], { cwd: primary, env }).status).not.toBe(0);

        const port = shellPort(
            (_command, args, options) => gitAt(options?.cwd ?? primary, args),
            (_command, args, options) => {
                gitAt(options?.cwd ?? primary, args);
            },
            primary
        );
        port.fetchMain();

        expect(gitAt(primary, ['rev-parse', 'FETCH_HEAD'])).toBe(nextMain);
        expect(gitAt(primary, ['for-each-ref', 'refs/tags'])).toBe('');
        expect(spawnSync('git', ['cat-file', '-e', tagSha], { cwd: primary, env }).status).not.toBe(0);
    });

    it('stamps the author App identity after the worktree exists and before the model and the lock', () => {
        const { port, calls } = fakePort();

        openLane('fix', 12, 'work', 'glm-5.3', port);

        const add = calls.findIndex((call) => call.startsWith('add:'));
        const stamp = calls.indexOf('stamp:/repo/.agents/worktrees/fix-12-work');
        const model = calls.findIndex((call) => call.startsWith('model:'));
        const lock = calls.findIndex((call) => call.startsWith('lock:'));
        expect(stamp).toBe(add + 1);
        expect(model).toBe(stamp + 1);
        expect(lock).toBeGreaterThan(stamp);
    });

    it('stamps a stack child at creation too', () => {
        const { port, calls } = fakePort();
        port.stackParent = (_path, childBranch) => ({
            version: 1,
            childBranch,
            parentBranch: 'agent/parent',
            forkHead: 'a'.repeat(40),
            parentHead: 'a'.repeat(40),
        });
        port.saveStack = () => {
            calls.push('descriptor');
        };
        port.worktreeAdd = (_path, _branch, reservedBranch) => {
            calls.push(`reserved:${reservedBranch}`);
        };

        openLane('fix', undefined, 'child', 'glm-5.3', port, '/repo/parent');

        const reserved = calls.indexOf('reserved:true');
        const stamp = calls.indexOf('stamp:/repo/.agents/worktrees/fix--child');
        const lock = calls.findIndex((call) => call.startsWith('lock:'));
        expect(reserved).toBeGreaterThanOrEqual(0);
        expect(stamp).toBe(reserved + 1);
        expect(lock).toBeGreaterThan(stamp);
    });

    /**
     * The port-level ledger above proves only that a method ran; the config writes themselves are
     * built in `shellPort`, so driving that with a fake runner is what puts the exact argv — and
     * the lane path as every command's working directory — under assertion.
     */
    it('emits the exact identity config sequence, in the lane path, for every command', () => {
        const commands: string[][] = [];
        const cwds: (string | undefined)[] = [];
        const run = (command: string, args: string[], options?: { cwd?: string }) => {
            commands.push([command, ...args]);
            cwds.push(options?.cwd);
        };

        spawnRecorder.record((recorded) => {
            const port = shellPort(() => `${process.cwd()}/.git`, run, process.cwd());
            port.stampAuthorIdentity('/repo/.agents/worktrees/fix--cleanup');
            return recorded;
        });

        expect(commands).toEqual([
            ['git', 'config', 'extensions.worktreeConfig', 'true'],
            ['git', 'config', '--worktree', 'user.name', 'hplovecraft208[bot]'],
            ['git', 'config', '--worktree', 'user.email', '318698904+hplovecraft208[bot]@users.noreply.github.com'],
            ['git', 'config', '--worktree', 'commit.gpgsign', 'false'],
        ]);
        expect(cwds.every((cwd) => cwd === '/repo/.agents/worktrees/fix--cleanup')).toBe(true);
    });

    it('reads an enabled shared extension instead of rewriting it', () => {
        const f = creationFixture();
        openLane('fix', undefined, 'first', 'glm-5.3', f.port);
        f.writes.length = 0;

        openLane('fix', undefined, 'second', 'glm-5.3', f.port);

        expect(f.git('config', '--get', 'extensions.worktreeConfig')).toBe('true');
        expect(f.writes).not.toContainEqual(['config', 'extensions.worktreeConfig', 'true']);
        expect(f.writes).toContainEqual(['config', '--worktree', 'user.name', 'hplovecraft208[bot]']);
    });

    it('writes the shared extension when the primary config has it off', () => {
        const f = creationFixture();
        f.git('config', 'extensions.worktreeConfig', 'false');

        openLane('fix', undefined, 'solo', 'glm-5.3', f.port);

        expect(f.writes).toContainEqual(['config', 'extensions.worktreeConfig', 'true']);
        expect(f.git('config', '--get', 'extensions.worktreeConfig')).toBe('true');
    });

    it('finishes the open when another writer briefly holds the shared config lock', () => {
        const lockPath = (root: string) => join(root, '.git', 'config.lock');
        let attempts = 0;
        const f = creationFixture((args, git) => {
            if (!args.some((arg) => arg.endsWith('.sourdaw-author-model'))) {
                return;
            }
            attempts += 1;
            const root = git('rev-parse', '--show-toplevel');
            if (attempts === 1) {
                writeFileSync(lockPath(root), '');
            } else {
                rmSync(lockPath(root));
            }
        });

        const lanePath = openLane('fix', undefined, 'solo', 'glm-5.3', f.port);

        expect(attempts).toBe(2);
        expect(f.git('config', '--get', 'branch.fix/solo.sourdaw-author-model')).toBe('glm-5.3');
        const lane = parseWorktrees(f.git('worktree', 'list', '--porcelain', '-z')).find(
            (tree) => tree.path === lanePath
        );
        expect(lane?.lockReason).toBe('active:sourdaw-author');
    });

    it('writes the shared extension when only an include enables it, because git ignores that value', () => {
        const f = creationFixture();
        const included = join(f.root, '.git', 'extension.cfg');
        writeFileSync(included, '[extensions]\n\tworktreeConfig = true\n');
        f.git('config', '--local', 'include.path', included);

        const lanePath = openLane('fix', undefined, 'solo', 'glm-5.3', f.port);

        expect(f.writes).toContainEqual(['config', 'extensions.worktreeConfig', 'true']);
        expect(f.git('config', '--local', '--get', 'extensions.worktreeConfig')).toBe('true');
        expect(f.gitAt(lanePath, ['config', '--worktree', '--get', 'user.name'])).toBe('hplovecraft208[bot]');
    });

    it('creates the worktree without taking the shared config lock for branch tracking', () => {
        let held = false;
        const f = creationFixture((args, git) => {
            const lock = join(git('rev-parse', '--show-toplevel'), '.git', 'config.lock');
            if (args[0] === 'worktree' && args[1] === 'add') {
                writeFileSync(lock, '');
                held = true;
            } else if (held) {
                rmSync(lock);
                held = false;
            }
        });
        f.git('remote', 'add', 'origin', f.root);

        const lanePath = openLane('fix', undefined, 'solo', 'glm-5.3', f.port);

        expect(f.git('config', '--get', '--default', '', 'branch.fix/solo.remote')).toBe('');
        expect(f.git('config', '--get', '--default', '', 'branch.fix/solo.merge')).toBe('');
        expect(f.gitAt(lanePath, ['config', '--worktree', '--get', 'user.name'])).toBe('hplovecraft208[bot]');
    });

    it('retries the shared extension write while another writer holds the config lock', () => {
        const f = creationFixture();
        const lock = join(f.root, '.git', 'config.lock');
        const waits: number[] = [];
        let attempts = 0;

        runAuthorIdentityStamp(
            f.parentPath,
            (_command, args, options) => {
                if (args[1] === 'extensions.worktreeConfig') {
                    attempts += 1;
                    if (attempts === 1) {
                        writeFileSync(lock, '');
                    } else {
                        rmSync(lock);
                    }
                }
                f.gitAt(options.cwd, args);
            },
            (_command, args, options) => f.gitAt(options.cwd, args),
            (milliseconds) => waits.push(milliseconds)
        );

        expect(attempts).toBe(2);
        expect(waits).toEqual([50]);
        expect(f.git('config', '--local', '--get', 'extensions.worktreeConfig')).toBe('true');
        expect(f.gitAt(f.parentPath, ['config', '--worktree', '--get', 'user.name'])).toBe('hplovecraft208[bot]');
    });

    it('records a stacked lane fork while another writer briefly holds the shared config lock', () => {
        let attempts = 0;
        const f = creationFixture((args, git) => {
            if (!args.some((arg) => arg.endsWith('.sourdaw-stack-fork'))) {
                return;
            }
            attempts += 1;
            const lock = join(git('rev-parse', '--show-toplevel'), '.git', 'config.lock');
            if (attempts === 1) {
                writeFileSync(lock, '');
            } else {
                rmSync(lock);
            }
        });

        openLane('fix', undefined, 'child', 'glm-5.3', f.port, f.parentPath);

        expect(attempts).toBe(2);
        expect(f.git('config', '--get', 'branch.fix/child.sourdaw-stack-fork')).toBe(f.head);
    });

    it('runs every shared config write in the C locale, whose lock error words the retry recognises', () => {
        const f = creationFixture();
        const locales = new Map<string, string | undefined>();
        const port = shellPort(
            (_command, args, options) => f.gitAt(options?.cwd ?? f.root, args),
            (_command, args, options) => {
                if (args[0] === 'fetch') {
                    return;
                }
                if (args[0] === 'config' && !args.includes('--worktree')) {
                    locales.set(args[1] ?? '', options?.env?.LC_ALL);
                }
                f.gitAt(options?.cwd ?? f.root, args);
            },
            f.root
        );
        port.log = () => undefined;

        openLane('fix', undefined, 'child', 'glm-5.3', port, f.parentPath);

        expect(locales).toEqual(
            new Map([
                ['branch.fix/child.sourdaw-stack-fork', 'C'],
                ['extensions.worktreeConfig', 'C'],
                ['branch.fix/child.sourdaw-author-model', 'C'],
            ])
        );
    });

    it('stamps values real git reads back in the opened lane', () => {
        const f = creationFixture();

        const lanePath = openLane('fix', undefined, 'solo', 'glm-5.3', f.port);

        expect(f.gitAt(lanePath, ['config', 'user.name'])).toBe('hplovecraft208[bot]');
        expect(f.gitAt(lanePath, ['config', 'user.email'])).toBe(
            '318698904+hplovecraft208[bot]@users.noreply.github.com'
        );
        expect(f.gitAt(lanePath, ['config', 'commit.gpgsign'])).toBe('false');
    });

    it('does not modify a primary checkout path', () => {
        const { port, calls } = fakePort();

        openLane('fix', 1, 'work', 'glm-5.3', port);

        expect(calls.some((call) => call.includes('/repo/.git') || call === 'add:/repo:')).toBe(false);
        expect(calls.every((call) => !call.startsWith('add:/repo:') || call.includes('.agents/worktrees'))).toBe(true);
    });

    it.each([
        [[], { slug: 'work', help: false }],
        [['12'], { issue: 12, slug: 'work', help: false }],
        [['12', 'beat'], { issue: 12, slug: 'beat', help: false }],
        [['beat'], { slug: 'beat', help: false }],
        [['lane-issue-optional'], { slug: 'lane-issue-optional', help: false }],
        [['--help'], { slug: 'work', help: true }],
        [['cleanup', '--model', 'glm-5.3'], { slug: 'cleanup', model: 'glm-5.3', help: false }],
        [['12', 'beat', '--model', 'GLM-5.3'], { issue: 12, slug: 'beat', model: 'glm-5.3', help: false }],
        [['cleanup', '--model', 'GLM-5.3-Flash'], { slug: 'cleanup', model: 'glm-5.3-flash', help: false }],
        [
            ['--model', 'kimi-k2.5', 'beat', '--stack-on', '/repo/.agents/worktrees/agent--parent'],
            {
                slug: 'beat',
                model: 'kimi-k2.5',
                stackOn: '/repo/.agents/worktrees/agent--parent',
                help: false,
            },
        ],
        [['cleanup', '--type', 'fix'], { slug: 'cleanup', type: 'fix', help: false }],
        [['--type', 'docs', '12', 'beat'], { issue: 12, slug: 'beat', type: 'docs', help: false }],
        [
            ['12', 'beat', '--model', 'glm-5.3', '--type', 'feat', '--stack-on', '/repo/parent'],
            { issue: 12, slug: 'beat', type: 'feat', model: 'glm-5.3', stackOn: '/repo/parent', help: false },
        ],
        [['agent', '--type', 'chore'], { slug: 'agent', type: 'chore', help: false }],
        [['fix', '--type', 'fix'], { slug: 'fix', type: 'fix', help: false }],
    ])('parses argv %j', (args, expected) => {
        expect(parseOpenLaneArgs(args)).toEqual(expected);
    });

    it.each(['kimi-k2.5', 'glm-5.3-flash', 'claude-sonnet-4.5', 'gpt-5.2-codex', 'kimi-thinking'])(
        'accepts qualified public model %s',
        (model) => {
            expect(parseOpenLaneArgs(['1234', 'some-slug', '--type', 'fix', '--model', model])).toMatchObject({
                model,
            });
        }
    );

    it.each([
        [['0'], /purely numeric/],
        [['2206', '12'], /purely numeric/],
        [['12', 'Work'], /slug/],
        [['beat', 'extra'], /unknown option/],
        [['12', 'beat', 'extra'], /unknown option/],
        [['--help', 'beat'], /--help/],
        [['cleanup', '--model', 'glm 5.3'], /the lowercase public name of the model itself/],
        [['cleanup', '--model', 'builtin:glm-5.3'], /the lowercase public name of the model itself/],
        [['cleanup', '--model', 'glm_5.3'], /the lowercase public name of the model itself/],
        [['1234', 'some-slug', '--type', 'fix', '--model', 'kimi'], /the lowercase public name of the model itself/],
        [['cleanup', '--model', '-glm'], /the lowercase public name of the model itself/],
        [['cleanup', '--model'], /--model requires the authoring model, e.g. glm-5.3-flash/],
        [
            ['cleanup', '--model', '--stack-on', '/repo/parent'],
            /--model requires the authoring model, e.g. glm-5.3-flash/,
        ],
        [['cleanup', '--model', 'glm-5.3', '--model', 'kimi-k2.5'], /usage/],
        [['cleanup', '--type', 'style'], /style.*not allowed/],
        [['cleanup', '--type', 'agent'], /legacy/],
        [['cleanup', '--type', 'hotfix'], /unknown lane type/],
        [['cleanup', '--type', 'FIX'], /unknown lane type/],
        [['cleanup', '--type', 'fix/12'], /unknown lane type/],
        [['cleanup', '--type', ''], /unknown lane type/],
        [['cleanup', '--type'], /--type requires/],
        [['cleanup', '--type', '--model', 'glm-5.3'], /--type requires/],
        [['cleanup', '--type', 'fix', '--type', 'docs'], /usage/],
    ])('rejects argv %j before creating a worktree', (args, message) => {
        const { port, calls } = fakePort();

        expect(() => {
            const parsed = parseOpenLaneArgs(args);
            openLane(parsed.type ?? 'fix', parsed.issue, parsed.slug, 'glm-5.3', port);
        }).toThrow(message);

        expect(calls).toEqual([]);
    });
});

describe('lane open requires the change type', () => {
    function captureErrors<Result>(body: () => Result): { result: Result; errors: string[] } {
        const errors: string[] = [];
        const errorSpy = vi
            .spyOn(console, 'error')
            .mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));
        try {
            return { result: body(), errors };
        } finally {
            errorSpy.mockRestore();
        }
    }

    it('refuses an open without --type, naming the allowed types, before any port work', () => {
        const { port, calls } = fakePort();

        const { result, errors } = captureErrors(() =>
            runCli(['cleanup', '--model', 'glm-5.3'], fakeCli(port), '/repo')
        );

        expect(result).toBe(1);
        expect(errors[0]).toMatch(/lane:open requires --type <type>/);
        expect(errors[0]).toMatch(/feat, fix, chore, docs, test, refactor, perf, build, ci/);
        expect(calls).toEqual([]);
    });

    it.each(['style', 'agent', 'hotfix', 'Fix'])('refuses --type %s before any port work', (type) => {
        const { port, calls } = fakePort();

        const { result, errors } = captureErrors(() =>
            runCli(['cleanup', '--type', type, '--model', 'glm-5.3'], fakeCli(port), '/repo')
        );

        expect(result).toBe(1);
        expect(errors[0]).toMatch(/lane type/);
        expect(errors[0]).toMatch(/choose one of feat, fix, chore, docs, test, refactor, perf, build, ci/);
        expect(calls).toEqual([]);
    });

    it.each([
        [['cleanup', '--type', 'docs', '--model', 'glm-5.3'], 'docs--cleanup', 'docs/cleanup'],
        [['5573', 'dont-save', '--type', 'fix', '--model', 'glm-5.3'], 'fix-5573-dont-save', 'fix/5573/dont-save'],
    ])('opens %j as %s on %s', (args, directory, branch) => {
        const { port, calls } = fakePort();

        const code = runCli(args, fakeCli(port), '/repo');

        expect(code).toBe(0);
        expect(calls).toContain(`add:/repo/.agents/worktrees/${directory}:${branch}`);
    });

    it('opens a typed stack child under a typed parent and under a legacy agent/ parent', () => {
        for (const parentBranch of ['fix/parent', 'agent/parent']) {
            const { port, calls } = fakePort();
            const head = 'a'.repeat(40);
            port.stackParent = (_path, childBranch) => ({
                version: 1,
                childBranch,
                parentBranch,
                forkHead: head,
                parentHead: head,
            });
            port.saveStack = () => {
                calls.push('descriptor');
            };

            openLane('feat', undefined, 'child', 'glm-5.3', port, '/repo/parent');

            expect(calls).toContain(`reserve:feat/child:${head}`);
        }
    });
});

describe('real Git stack parent recognition', () => {
    it.each(['fix/parent', 'fix/12/parent', 'agent/12/parent'])('accepts %s as an author-locked parent', (branch) => {
        const f = creationFixture(() => undefined, branch);

        const lane = openLane('feat', undefined, 'child', 'glm-5.3', f.port, f.parentPath);

        expect(f.git('rev-parse', 'feat/child')).toBe(f.head);
        expect(readLaneStack(f.root, 'feat/child')?.parentBranch).toBe(branch);
        expect(lane).toBe(join(f.root, '.agents', 'worktrees', 'feat--child'));
    });

    it('refuses a parent with an uncommitted file before reading its head', () => {
        const f = creationFixture();
        writeFileSync(join(f.parentPath, 'draft'), 'draft\n');

        expect(() => openLane('feat', undefined, 'child', 'glm-5.3', f.port, f.parentPath)).toThrow(
            'stack parent has uncommitted changes'
        );
        expect(readLaneStack(f.root, 'feat/child')).toBeUndefined();
        expect(f.git('branch', '--list', 'feat/child')).toBe('');
    });

    it.each([
        ['its branch ref moves', ['commit', '--allow-empty', '-m', 'feat: racing parent commit']],
        ['its HEAD switches to another lane branch', ['switch', '-q', '-c', 'fix/other']],
    ])('refuses a parent whose fork head is read and then %s', (_label, race) => {
        let raced = false;
        const f = creationFixture(
            () => undefined,
            'agent/parent',
            (args, parentGit) => {
                if (!raced && args[0] === 'symbolic-ref') {
                    raced = true;
                    parentGit(...race);
                }
            }
        );

        expect(() => openLane('feat', undefined, 'child', 'glm-5.3', f.port, f.parentPath)).toThrow(
            'stack parent branch changed during creation'
        );
        expect(raced).toBe(true);
        expect(readLaneStack(f.root, 'feat/child')).toBeUndefined();
        expect(f.git('branch', '--list', 'feat/child')).toBe('');
    });

    it.each(['hotfix/parent', 'style/parent', 'release/1.2'])('refuses %s as a stack parent', (branch) => {
        const f = creationFixture(() => undefined, branch);

        expect(() => openLane('feat', undefined, 'child', 'glm-5.3', f.port, f.parentPath)).toThrow(
            /stack parent must be an exact author-locked lane/
        );
        expect(readLaneStack(f.root, 'feat/child')).toBeUndefined();
    });
});

/**
 * `--model` is the lane's record of who authored its code: lane:publish reads it back to label the
 * pull request, so opening without it must leave nothing behind and invalid spellings must be
 * refused with the rule rather than silently recorded.
 */
describe('lane open records the authoring model', () => {
    it('refuses an open without --model before any port work can create or reserve anything', () => {
        const { port, calls } = fakePort();
        const errors: string[] = [];
        const errorSpy = vi
            .spyOn(console, 'error')
            .mockImplementation((...values: unknown[]) => errors.push(values.join(' ')));

        try {
            expect(runCli(['cleanup', '--type', 'fix'], fakeCli(port), '/repo')).toBe(1);
        } finally {
            errorSpy.mockRestore();
        }

        expect(errors[0]).toMatch(/lane:open requires --model <model>/);
        expect(errors[0]).toMatch(/the lowercase public name of the model itself/);
        expect(calls).toEqual([]);
    });

    it('records the model for the branch in the primary checkout config', () => {
        const { port, calls } = fakePort();

        openLane('fix', 12, 'work', 'glm-5.3', port);

        expect(calls).toContain('model:fix/12/work:glm-5.3');
    });

    it('records a capability variant verbatim and echoes it, keeping the path the final line', () => {
        const { port, calls, logs } = fakePort();

        const path = openLane('fix', undefined, 'flash', 'glm-5.3-flash', port);

        expect(calls).toContain('model:fix/flash:glm-5.3-flash');
        expect(logs).toEqual(['authoring model: glm-5.3-flash', EXPECTED_FIRST_INSTALL_LINE, path]);
    });

    it('persists branch.<branch>.sourdaw-author-model in the primary root next to stack lineage', () => {
        const f = creationFixture();

        openLane('fix', undefined, 'solo', 'glm-5.3', f.port);

        expect(f.git('config', '--get', 'branch.fix/solo.sourdaw-author-model')).toBe('glm-5.3');
    });
});

/**
 * Issue #4118: a lane whose node_modules symlinks into another checkout makes every pnpm run
 * through the link rewrite that checkout's install metadata, and the next pnpm run there aborts
 * every trusted delivery script with ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY. lane:open
 * refuses the configuration before locking the lane.
 */
describe('lane open refuses a node_modules symlinked outside the lane', () => {
    it('refuses with the symlink, the target, and the sanctioned route, before the lock', () => {
        const { port, calls } = fakePort(false, () => '/other-checkout/node_modules');

        expect(() => openLane('fix', 12, 'work', 'glm-5.3', port)).toThrow(
            /node_modules is a symlink to \/other-checkout\/node_modules, outside the lane[\s\S]*`pnpm install` in \/repo\/\.agents\/worktrees\/fix-12-work/
        );
        expect(calls).toContain('add:/repo/.agents/worktrees/fix-12-work:fix/12/work');
        expect(calls).not.toContain('lock:/repo/.agents/worktrees/fix-12-work');
    });

    it('locks the lane when node_modules is a real directory or absent', () => {
        const { port, calls } = fakePort(false, () => undefined);

        openLane('fix', 12, 'work', 'glm-5.3', port);

        expect(calls).toContain('lock:/repo/.agents/worktrees/fix-12-work');
    });

    it('locks the lane when the link resolves inside the lane root', () => {
        const { port, calls } = fakePort(false, () => '/repo/.agents/worktrees/fix-12-work/vendor/store');

        openLane('fix', 12, 'work', 'glm-5.3', port);

        expect(calls).toContain('lock:/repo/.agents/worktrees/fix-12-work');
    });
});

describe('shared git config writes', () => {
    const contended = () =>
        new Error('git failed with exit 255: error: could not lock config file /repo/.git/config: File exists');

    it('retries a write whose config lock another writer holds, then stops once it lands', () => {
        const waits: number[] = [];
        let attempts = 0;

        runSharedConfigWrite(
            () => {
                attempts += 1;
                if (attempts < 3) {
                    throw contended();
                }
            },
            (milliseconds) => waits.push(milliseconds)
        );

        expect(attempts).toBe(3);
        expect(waits).toEqual([50, 100]);
    });

    it('gives up after its bounded waits and surfaces the contended error', () => {
        const waits: number[] = [];
        let attempts = 0;

        expect(() =>
            runSharedConfigWrite(
                () => {
                    attempts += 1;
                    throw contended();
                },
                (milliseconds) => waits.push(milliseconds)
            )
        ).toThrow('could not lock config file');
        expect(attempts).toBe(8);
        expect(waits).toEqual([50, 100, 200, 400, 800, 1600, 3200]);
    });

    it('throws any other failure at once without waiting', () => {
        const waits: number[] = [];
        let attempts = 0;

        expect(() =>
            runSharedConfigWrite(
                () => {
                    attempts += 1;
                    throw new Error('git failed with exit 128: fatal: not a git repository');
                },
                (milliseconds) => waits.push(milliseconds)
            )
        ).toThrow('not a git repository');
        expect(attempts).toBe(1);
        expect(waits).toEqual([]);
    });
});
