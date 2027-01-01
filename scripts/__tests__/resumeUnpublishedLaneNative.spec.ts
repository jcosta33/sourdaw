import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { claimCommentBody, releasedClaimBody } from '../claimTrackerIssue.ts';
import { registerCustomLane } from '../customLanePath.ts';
import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_LOCK_REASON,
    ORCHESTRATOR_USER_NODE_ID,
} from '../githubAppIdentity.ts';
import { WORKFLOW_STATUS_DEFINITIONS } from '../issueStatus.ts';
import { BOOTSTRAP_PATH, trustedDependencyGraphs } from '../trusted-github/command-closures.ts';
import { resolveTrustedExecutable } from '../trustedGithubWriteBootstrap.ts';

import {
    launcherFixtureOrigin,
    publishLauncherOrigin,
    writeLocalLauncher,
    writeTrustedLauncherRuntime,
} from './fixtures/trustedLauncherOrigin.ts';

const repository = resolve(import.meta.dirname, '../..');
const gitTimeoutMs = 5_000;
const nativeTimeoutMs = 25_000;
const fixtureGitCallLimit = 40;
const caseTimeout = (runs: number) => fixtureGitCallLimit * gitTimeoutMs + runs * nativeTimeoutMs + 10_000;
const claim = '11111111-1111-4111-8111-111111111111';
const otherClaim = '22222222-2222-4222-8222-222222222222';
const comment = {
    event: 'commented',
    id: 50,
    body: claimCommentBody(claim),
    user: { node_id: ORCHESTRATOR_USER_NODE_ID },
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
};

type FixturePlacement = { subject: 'source' | 'destination'; kind: 'external' | 'custom managed' };

function fixture(run: (fixture: ReturnType<typeof setup>) => void, placement?: FixturePlacement) {
    const container = mkdtempSync(join(tmpdir(), 'sourdaw-resume-native-'));
    const root = placement === undefined ? container : join(container, 'primary');
    mkdirSync(root, { recursive: true });
    try {
        run(setup(root, placement));
    } finally {
        rmSync(container, { recursive: true, force: true });
    }
}

function setup(root: string, placement?: FixturePlacement) {
    const gitPath = resolveTrustedExecutable('git');
    const bin = join(root, '.git', 'fixture-bin');
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_COUNT: '0',
        GIT_TRACE2_EVENT: '0',
    };
    for (const key of Object.keys(env)) {
        if (key.startsWith('SOURDAW_TRUSTED_')) {
            delete env[key];
        }
    }
    let gitCalls = 0;
    const git = (args: string[], cwd = root) => {
        gitCalls += 1;
        expect(gitCalls).toBeLessThanOrEqual(fixtureGitCallLimit);
        const result = spawnSync(gitPath, ['-c', 'core.fsmonitor=false', ...args], {
            cwd,
            env,
            encoding: 'utf8',
            timeout: gitTimeoutMs,
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
    };
    git(['init', '--quiet', '--initial-branch=main']);
    mkdirSync(bin);
    writeFileSync(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    symlinkSync(gitPath, join(bin, 'git'));
    const statuses = WORKFLOW_STATUS_DEFINITIONS.map(({ name, category }, index) => ({
        id: `S${index}`,
        name,
        category: { key: category, state: 'OPEN' },
    }));
    const statePath = join(root, '.git', 'remote.json');
    const callsPath = join(root, '.git', 'calls.json');
    const remote = {
        status: 'In progress',
        timeline: [comment],
        published: false,
        publishedBranch: '',
        history: false,
        raceAt: 0,
        reads: 0,
        interrupted: false,
    };
    writeFileSync(statePath, JSON.stringify(remote));
    writeFileSync(callsPath, '[]');
    writeFileSync(
        join(bin, 'gh'),
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const path = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(path));
const callsPath = ${JSON.stringify(callsPath)};
const calls = JSON.parse(fs.readFileSync(callsPath)); calls.push(args);
fs.writeFileSync(callsPath, JSON.stringify(calls));
const out = value => process.stdout.write(JSON.stringify(value));
if (args[0] === 'auth') { process.stdout.write('fixture-' + 'reader'); process.exit(0); }
if (args.includes('user')) { out({type:'User',node_id:${JSON.stringify(ORCHESTRATOR_USER_NODE_ID)}}); process.exit(0); }
if (args.includes('graphql')) {
    const query = args.find(arg => arg.startsWith('query='));
    if (!query?.startsWith('query=query(') || query.includes('mutation')) throw Error('remote mutation refused');
    const statuses = ${JSON.stringify(statuses)};
    out({data:{repository:{planningStatuses:{totalCount:statuses.length,nodes:statuses},issue:{
        id:'I7',state:'OPEN',status:statuses.find(s=>s.name===state.status),labels:{totalCount:0,nodes:[]}
    }}}}); process.exit(0);
}
if (args.at(-1).includes('/timeline?')) {
    state.reads++;
    if (state.raceAt && state.reads >= state.raceAt) state.timeline = [];
    if (state.interrupted && state.reads >= 5) throw Error('controlled readback interruption');
    fs.writeFileSync(path,JSON.stringify(state)); out([state.timeline]); process.exit(0);
}
if (!args.includes('GET')) throw Error('non-GET remote operation refused');
if (args.at(-1).includes('/matching-refs/')) {
    const branch = decodeURIComponent(args.at(-1).split('/heads/')[1]);
    out([state.published || state.publishedBranch === branch ? [{ref:'refs/heads/'+branch}] : []]); process.exit(0);
}
if (args.at(-1).includes('/pulls?')) { out([state.history ? [{number:12}] : []]); process.exit(0); }
throw Error('unexpected GitHub request '+JSON.stringify(args));
`,
        { mode: 0o700 }
    );
    env.PATH = [bin, dirname(process.execPath)].join(delimiter);
    mkdirSync(join(root, 'scripts'));
    for (const path of trustedDependencyGraphs['lane:resume']) {
        const target = join(root, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(join(repository, path)));
    }
    writeLocalLauncher(join(root, BOOTSTRAP_PATH), launcherFixtureOrigin(root));
    writeTrustedLauncherRuntime(root);
    const manifest = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));
    writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', scripts: { 'lane:resume': manifest.scripts['lane:resume'] } })
    );
    writeFileSync(join(root, '.gitignore'), '.agents/\n');
    writeFileSync(join(root, 'work.txt'), 'main\n');
    git(['config', 'user.name', AUTHOR_BOT_COMMIT_NAME]);
    git(['config', 'user.email', AUTHOR_BOT_COMMIT_EMAIL]);
    git(['config', 'commit.gpgsign', 'false']);
    git(['config', 'extensions.worktreeConfig', 'true']);
    git(['add', '.']);
    git(['commit', '-qm', 'fixture main']);
    git(['remote', 'add', 'origin', root]);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const base = git(['rev-parse', 'HEAD']);
    const parent = join(root, '.agents', 'worktrees');
    mkdirSync(parent, { recursive: true });
    const lanePath = (subject: FixturePlacement['subject']) => {
        const slug = subject === 'source' ? 'original' : 'successor';
        if (placement?.subject === subject) {
            if (placement.kind === 'external') {
                return join(dirname(root), `${subject}-lane`);
            }
            return join(parent, `${subject}-custom`);
        }
        return join(parent, `fix-7-${slug}`);
    };
    const source = lanePath('source');
    const destination = lanePath('destination');
    const open = (path: string, branch: string) => {
        git(['worktree', 'add', '--no-track', '-b', branch, path, 'origin/main']);
        git(['config', '--worktree', 'user.name', AUTHOR_BOT_COMMIT_NAME], path);
        git(['config', '--worktree', 'user.email', AUTHOR_BOT_COMMIT_EMAIL], path);
        git(['config', '--worktree', 'commit.gpgsign', 'false'], path);
        git(['config', `branch.${branch}.sourdaw-author-model`, 'gpt-6.1-sol']);
        registerCustomLane(root, path);
        git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, path]);
    };
    open(source, 'fix/7/original');
    writeFileSync(join(source, 'work.txt'), 'incumbent committed work\n');
    git(['add', 'work.txt'], source);
    git(['commit', '-qm', 'fixture source'], source);
    const head = git(['rev-parse', 'HEAD'], source);
    const sourceAdmin = git(['rev-parse', '--absolute-git-dir'], source);
    rmSync(source, { recursive: true });
    open(destination, 'fix/7/successor');
    const destinationAdmin = git(['rev-parse', '--absolute-git-dir'], destination);
    publishLauncherOrigin(git, launcherFixtureOrigin(root));
    const receipts = join(root, '.git', 'sourdaw-lane-resumptions');
    const args = ['7', '--claim', claim, '--from', source, '--expected-head', head, '--lane', destination];
    const invoke = () => {
        const result = spawnSync(process.execPath, ['--run', 'lane:resume', '--', ...args], {
            cwd: root,
            env,
            encoding: 'utf8',
            timeout: nativeTimeoutMs,
        });
        expect(result.error).toBeUndefined();
        return result;
    };
    const update = (changes: Partial<typeof remote>) => {
        writeFileSync(statePath, JSON.stringify({ ...remote, ...changes }));
    };
    const preserved = () => ({
        sourceHead: git(['rev-parse', 'refs/heads/fix/7/original']),
        destinationHead: git(['rev-parse', 'HEAD'], destination),
        sourceIndex: createHash('sha256')
            .update(readFileSync(join(sourceAdmin, 'index')))
            .digest('hex'),
        destinationIndex: createHash('sha256')
            .update(readFileSync(join(destinationAdmin, 'index')))
            .digest('hex'),
        lock: readFileSync(join(sourceAdmin, 'locked'), 'utf8'),
        registrations: git(['worktree', 'list', '--porcelain']),
        work: readFileSync(join(destination, 'work.txt'), 'utf8'),
    });
    return {
        root,
        git,
        source,
        sourceAdmin,
        destination,
        open,
        head,
        base,
        args,
        invoke,
        update,
        receipts,
        callsPath,
        preserved,
    };
}

describe('native missing unpublished lane admission', () => {
    it('uses the real pinned package entry and replays without changing custody', { timeout: caseTimeout(2) }, () => {
        fixture((f) => {
            const before = f.preserved();
            const admitted = f.invoke();
            expect(admitted.status, admitted.stderr).toBe(0);
            expect(admitted.stdout).toContain('admitted issue #7 under claim comment 50');
            const path = join(f.receipts, '7-50.json');
            const bytes = readFileSync(path, 'utf8');
            const inode = lstatSync(path).ino;
            expect(lstatSync(path).mode & 0o777).toBe(0o600);
            expect(JSON.parse(bytes)).toMatchObject({ source: { head: f.head }, destination: { base: f.base } });
            expect(f.preserved()).toEqual(before);
            expect(existsSync(f.source)).toBe(false);
            const replay = f.invoke();
            expect(replay.status, replay.stderr).toBe(0);
            expect(replay.stdout).toContain('replayed issue #7');
            expect(readFileSync(path, 'utf8')).toBe(bytes);
            expect(lstatSync(path).ino).toBe(inode);
            expect(f.preserved()).toEqual(before);
            const calls: string[][] = JSON.parse(readFileSync(f.callsPath, 'utf8'));
            expect(
                calls.some(
                    (args) =>
                        args.includes('POST') ||
                        args.includes('PATCH') ||
                        args.includes('DELETE') ||
                        args.some((arg) => arg.startsWith('query=mutation'))
                )
            ).toBe(false);
        });
    });

    it.each(['mismatched', 'released', 'prior epoch', 'racing', 'wrong status'])(
        'refuses a %s claim without replacing the ordinary tracker claim',
        { timeout: caseTimeout(1) },
        (kind) => {
            fixture((f) => {
                if (kind === 'mismatched') {
                    f.args[2] = otherClaim;
                }
                if (kind === 'released') {
                    f.update({
                        timeline: [{ ...comment, body: releasedClaimBody({ token: claim, version: 'v2' }) }],
                    });
                }
                if (kind === 'prior epoch') {
                    f.update({ timeline: [comment, { ...comment, event: 'reopened', id: 51 }] });
                }
                if (kind === 'racing') {
                    f.update({ raceAt: 3 });
                }
                if (kind === 'wrong status') {
                    f.update({ status: 'Todo' });
                }
                const result = f.invoke();
                expect(result.status).toBe(1);
                expect(result.stderr).toMatch(/current active incumbent claim|native status is In progress/);
                expect(existsSync(f.receipts)).toBe(false);
            });
        }
    );

    it.each(['remote branch', 'PR history', 'source operation', 'source path', 'wrong head', 'staged index'])(
        'retains %s evidence and refuses admission',
        { timeout: caseTimeout(1) },
        (kind) => {
            fixture((f) => {
                if (kind === 'remote branch') {
                    f.update({ published: true });
                }
                if (kind === 'PR history') {
                    f.update({ history: true });
                }
                if (kind === 'source operation') {
                    writeFileSync(join(f.sourceAdmin, 'MERGE_HEAD'), `${f.base}\n`);
                }
                if (kind === 'source path') {
                    mkdirSync(f.source);
                }
                if (kind === 'wrong head') {
                    f.args[6] = f.base;
                }
                if (kind === 'staged index') {
                    f.git(['--git-dir', f.sourceAdmin, 'read-tree', f.base]);
                }
                const before = f.preserved();
                const result = f.invoke();
                expect(result.status).toBe(1);
                expect(existsSync(f.receipts)).toBe(false);
                expect(f.preserved()).toEqual(before);
            });
        }
    );

    it.each<FixturePlacement>([
        { subject: 'source', kind: 'external' },
        { subject: 'source', kind: 'custom managed' },
        { subject: 'destination', kind: 'external' },
        { subject: 'destination', kind: 'custom managed' },
    ])('refuses $kind $subject placement and preserves custody', { timeout: caseTimeout(1) }, (placement) => {
        fixture((f) => {
            expect(existsSync(f.source)).toBe(false);
            expect(existsSync(f.destination)).toBe(true);
            expect(f.git(['status', '--porcelain=v1'], f.destination)).toBe('');
            mkdirSync(f.receipts, { mode: 0o700 });
            writeFileSync(join(f.receipts, '8-77.json'), '{"retained":true}\n', { mode: 0o600 });
            const receiptSnapshot = () =>
                readdirSync(f.receipts)
                    .sort()
                    .map((name) => [name, readFileSync(join(f.receipts, name), 'utf8')]);
            const refs = f.git(['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)']);
            const before = f.preserved();
            const receipts = receiptSnapshot();
            const result = f.invoke();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('default branch-derived managed path');
            expect(f.git(['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)'])).toBe(refs);
            expect(f.preserved()).toEqual(before);
            expect(receiptSnapshot()).toEqual(receipts);
            expect(existsSync(join(f.receipts, '7-50.json'))).toBe(false);
        }, placement);
    });

    it.each(['source', 'destination'] as const)(
        'refuses a symbolic %s branch at the unchanged expected commit',
        { timeout: caseTimeout(1) },
        (subject) => {
            fixture((f) => {
                const branch = subject === 'source' ? 'fix/7/original' : 'fix/7/successor';
                const head = subject === 'source' ? f.head : f.base;
                const targetBranch = `fix/7/published-${subject}`;
                const target = `refs/heads/${targetBranch}`;
                f.update({ publishedBranch: targetBranch });
                f.git(['update-ref', target, head]);
                f.git(['symbolic-ref', `refs/heads/${branch}`, target]);
                const observeRef = () =>
                    f.git(['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)', `refs/heads/${branch}`]);
                const alias = observeRef();
                const before = f.preserved();
                const result = f.invoke();
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('requires a direct branch ref with its retained commit');
                expect(existsSync(f.receipts)).toBe(false);
                expect(observeRef()).toBe(alias);
                expect(f.preserved()).toEqual(before);
            });
        }
    );

    it.each(['dirty', 'competing', 'foreign stamp', 'moved ref', 'redirected index', 'redirected worktree'])(
        'refuses a %s destination',
        { timeout: caseTimeout(1) },
        (kind) => {
            fixture((f) => {
                if (kind === 'dirty') {
                    writeFileSync(join(f.destination, 'untracked.txt'), 'preserve\n');
                }
                if (kind === 'competing') {
                    f.open(join(dirname(f.destination), 'fix-7-rival'), 'fix/7/rival');
                }
                if (kind === 'foreign stamp') {
                    f.git(['config', '--worktree', 'user.name', 'Foreign'], f.destination);
                }
                if (kind === 'moved ref') {
                    f.git(['update-ref', 'refs/heads/fix/7/successor', f.head]);
                }
                if (kind === 'redirected worktree') {
                    f.git(['config', '--worktree', 'core.worktree', f.root], f.destination);
                }
                if (kind === 'redirected index') {
                    const index = join(f.git(['rev-parse', '--absolute-git-dir'], f.destination), 'index');
                    renameSync(index, `${index}.preserved`);
                    symlinkSync(`${index}.preserved`, index);
                }
                const result = f.invoke();
                expect(result.status).toBe(1);
                expect(existsSync(f.receipts)).toBe(false);
            });
        }
    );

    it(
        'retains a created receipt on interrupted readback and refuses changed identities on replay',
        { timeout: caseTimeout(3) },
        () => {
            fixture((f) => {
                f.update({ interrupted: true });
                const interrupted = f.invoke();
                expect(interrupted.status).toBe(1);
                expect(interrupted.stderr).toContain('controlled readback interruption');
                expect(readdirSync(f.receipts)).toEqual(['7-50.json']);
                f.update({ interrupted: false });
                expect(f.invoke().status).toBe(0);
                const path = join(f.receipts, '7-50.json');
                const bytes = readFileSync(path, 'utf8');
                const old = `${f.destination}.preserved`;
                renameSync(f.destination, old);
                mkdirSync(f.destination);
                for (const entry of readdirSync(old)) {
                    cpSync(join(old, entry), join(f.destination, entry), { recursive: true });
                }
                const result = f.invoke();
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('receipt conflicts with current custody');
                expect(readFileSync(path, 'utf8')).toBe(bytes);
            });
        }
    );

    it(
        'replays after an unrelated additive main advance while retaining the original source pin',
        { timeout: caseTimeout(2) },
        () => {
            fixture((f) => {
                expect(f.invoke().status).toBe(0);
                const path = join(f.receipts, '7-50.json');
                const bytes = readFileSync(path, 'utf8');
                writeFileSync(join(f.root, 'unrelated.txt'), 'later main\n');
                f.git(['add', 'unrelated.txt']);
                f.git(['commit', '-qm', 'fixture additive main advance']);
                f.git(['push', '--quiet', launcherFixtureOrigin(f.root), 'HEAD:refs/heads/main']);
                const replay = f.invoke();
                expect(replay.status, replay.stderr).toBe(0);
                expect(replay.stdout).toContain('replayed issue #7');
                expect(readFileSync(path, 'utf8')).toBe(bytes);
                expect(JSON.parse(bytes).sourcePin).toBe(f.base);
            });
        }
    );

    it(
        'does not introduce a blanket historical guard-receipt veto or remove retained evidence',
        { timeout: caseTimeout(1) },
        () => {
            fixture((f) => {
                const directory = join(f.root, '.agents', 'guard-failures');
                mkdirSync(directory);
                const path = join(directory, 'historical.json');
                const bytes = 'historical evidence stays outside admission\n';
                writeFileSync(path, bytes);
                const result = f.invoke();
                expect(result.status, result.stderr).toBe(0);
                expect(readFileSync(path, 'utf8')).toBe(bytes);
            });
        }
    );

    it('refuses a content filter subsection containing =', { timeout: caseTimeout(1) }, () => {
        fixture((f) => {
            f.git(['config', '--worktree', 'filter.a=b.clean', 'false'], f.destination);
            const before = f.preserved();
            const result = f.invoke();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('malformed content filter configuration');
            expect(existsSync(f.receipts)).toBe(false);
            expect(f.preserved()).toEqual(before);
        });
    });

    it.each(['unknown-command', '__proto__', 'constructor', 'toString'])(
        'rejects %s before primary binding or tool resolution',
        { timeout: nativeTimeoutMs + 1_000 },
        (command) => {
            const result = spawnSync(process.execPath, [join(repository, BOOTSTRAP_PATH), command], {
                cwd: tmpdir(),
                env: { ...process.env, PATH: '' },
                encoding: 'utf8',
                timeout: nativeTimeoutMs,
            });
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('usage: trustedGithubWriteBootstrap.ts');
            expect(result.stderr).not.toMatch(/protected primary|trusted git executable/);
        }
    );
});
