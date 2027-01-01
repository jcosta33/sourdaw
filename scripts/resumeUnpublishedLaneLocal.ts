import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    fsyncSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { canonicalJson, isJsonValue, type JsonValue } from './canonicalRecord.ts';
import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_LOCK_REASON,
    githubAuthorizationGitEnv,
    spawnCapture,
} from './githubAppIdentity.ts';
import { administrationDirectory, runningOperation } from './laneOperationProbe.ts';
import { fail, parseLaneBranch } from './prContract.ts';
import { laneStackPath } from './stackedLanes.ts';

export type ResumeRuntime = {
    primaryRoot: string;
    commonDir: string;
    gitPath: string;
    ghPath: string;
    originCommit: string;
};

export type ResumeRequest = { issue: number; claim: string; from: string; expectedHead: string; lane: string };

function info(path: string) {
    return lstatSync(path, { throwIfNoEntry: false });
}

function identity(path: string): string {
    const stat = info(path);
    if (stat?.isDirectory() !== true || realpathSync(path) !== path) {
        return fail(`lane:resume requires an unchanged real directory: ${path}`);
    }
    return canonicalJson([stat.dev, stat.ino, stat.birthtimeMs]);
}

function regularBytes(path: string): Buffer {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = fstatSync(fd);
        const current = lstatSync(path);
        if (!opened.isFile() || !current.isFile() || opened.dev !== current.dev || opened.ino !== current.ino) {
            fail(`lane:resume refuses redirected metadata: ${path}`);
        }
        return readFileSync(fd);
    } finally {
        closeSync(fd);
    }
}

function text(path: string): string {
    return regularBytes(path)
        .toString('utf8')
        .replace(/\r?\n$/, '');
}

function digest(path: string): string {
    return createHash('sha256').update(regularBytes(path)).digest('hex');
}

function assertIdle(admin: string): void {
    for (const name of [
        'index.lock',
        'HEAD.lock',
        'MERGE_HEAD',
        'AUTO_MERGE',
        'CHERRY_PICK_HEAD',
        'REVERT_HEAD',
        'REBASE_HEAD',
        'BISECT_START',
        'rebase-apply',
        'rebase-merge',
        'sequencer',
    ]) {
        if (info(join(admin, name)) !== undefined) {
            fail(`lane:resume refuses an in-flight Git operation: ${join(admin, name)}`);
        }
    }
}

type ResumeGit = ReturnType<typeof readOnlyGit>;
type LaneSnapshot = ReturnType<typeof snapshotLane>;

function readOnlyGit(runtime: ResumeRuntime) {
    const env = { ...githubAuthorizationGitEnv(), GIT_OPTIONAL_LOCKS: '0' };
    const baseOptions = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
    const capture = (options: string[], args: string[], cwd = runtime.primaryRoot) =>
        spawnCapture(runtime.gitPath, [...options, ...args], { cwd, env, trim: false }).replace(/\r?\n$/, '');
    const git = (args: string[], cwd = runtime.primaryRoot) => {
        const options = [...baseOptions];
        const at = args.indexOf('-C');
        const configuredCwd = at === -1 ? cwd : args[at + 1];
        if (configuredCwd === undefined) {
            return fail('lane:resume requires an exact Git working directory');
        }
        const names = capture(baseOptions, ['config', '--null', '--name-only', '--list'], configuredCwd).split('\0');
        for (const name of names) {
            if (/^filter\..+\.(clean|smudge|process|required)$/i.test(name)) {
                if (/[\r\n=]/.test(name)) {
                    fail('lane:resume refuses malformed content filter configuration');
                }
                options.push('-c', `${name}=${name.toLowerCase().endsWith('.required') ? 'false' : ''}`);
            }
        }
        return capture(options, args, cwd);
    };
    return git;
}

function administration(path: string, runtime: ResumeRuntime, git: ResumeGit): string {
    const commonDir = runtime.commonDir;
    const shell = { capture: (_command: string, args: string[]) => git(args) };
    const admin = administrationDirectory(path, shell, runtime.primaryRoot);
    if (resolve(admin, text(join(admin, 'commondir'))) !== commonDir) {
        fail('lane:resume worktree has a different common repository');
    }
    assertIdle(admin);
    if (runningOperation(path, shell, runtime.primaryRoot) !== undefined) {
        fail('lane:resume refuses an in-flight Git operation');
    }
    if (text(join(admin, 'locked')) !== AUTHOR_LOCK_REASON) {
        fail('lane:resume requires the native author lock');
    }
    return admin;
}

function directBranchHead(branch: string, git: ResumeGit): string {
    const reference = `refs/heads/${branch}`;
    const rows = git(['for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)', reference])
        .split('\n')
        .map((row) => row.split('\0'))
        .filter((row) => row[0] === reference);
    const row = rows[0];
    const [name, symbolicTarget, head] = row ?? [];
    if (
        rows.length !== 1 ||
        row?.length !== 3 ||
        name !== reference ||
        symbolicTarget !== '' ||
        head === undefined ||
        !/^[0-9a-f]{40}$/.test(head)
    ) {
        fail('lane:resume requires a direct branch ref with its retained commit');
    }
    return head;
}

function snapshotLane(path: string, issue: number, runtime: ResumeRuntime, git: ResumeGit) {
    const commonDir = runtime.commonDir;
    const parent = join(runtime.primaryRoot, '.agents', 'worktrees');
    identity(parent);
    if (dirname(path) !== parent || resolve(path) !== path) {
        fail(
            'lane:resume supports only default branch-derived managed paths under .agents/worktrees (<type>-<issue>-<slug>)'
        );
    }
    const admin = administration(path, runtime, git);
    const head = text(join(admin, 'HEAD'));
    const prefix = 'ref: refs/heads/';
    const branch = head.startsWith(prefix) ? head.slice(prefix.length) : '';
    const parsed = parseLaneBranch(branch);
    if (parsed?.issue !== issue || parsed.prefix === 'agent' || basename(path) !== branch.replaceAll('/', '-')) {
        fail(
            'lane:resume requires an issue-bound branch at its default branch-derived managed path (<type>-<issue>-<slug>)'
        );
    }
    const model = git(['config', '--get', '--default', '', `branch.${branch}.sourdaw-author-model`]);
    if (!/^[a-z0-9][a-z0-9.+-]{0,39}$/.test(model)) {
        fail('lane:resume requires the recorded author model');
    }
    const configNames = git(['config', '--null', '--name-only', '--list']).split('\0');
    if (
        configNames.includes(`branch.${branch}.sourdaw-stack-fork`) ||
        info(laneStackPath(runtime.primaryRoot, branch)) !== undefined
    ) {
        fail('lane:resume refuses retained stack provenance');
    }
    const adminGit = [`--git-dir=${admin}`];
    const localSha = directBranchHead(branch, git);
    const sha = git([...adminGit, 'rev-parse', '--verify', 'HEAD^{commit}']);
    if (sha !== localSha || !/^[0-9a-f]{40}$/.test(sha)) {
        fail('lane:resume branch moved away from its retained head');
    }
    const index = digest(join(admin, 'index'));
    if (
        git([...adminGit, 'ls-files', '--unmerged', '-z']) !== '' ||
        git([...adminGit, 'diff-index', '--cached', '--raw', '--no-ext-diff', sha, '--']) !== ''
    ) {
        fail('lane:resume retained index must match its expected commit without unmerged entries');
    }
    if (info(join(commonDir, 'refs', 'heads', `${branch}.lock`)) !== undefined) {
        fail('lane:resume branch has an in-flight ref writer');
    }
    return { path, admin, administration: identity(admin), branch, head: sha, index, model };
}

function freshDestination(destination: LaneSnapshot, runtime: ResumeRuntime, git: ResumeGit): string {
    const commonDir = runtime.commonDir;
    const checkout = identity(destination.path);
    if (text(join(destination.path, '.git')) !== `gitdir: ${destination.admin}`) {
        fail('lane:resume destination Git pointer changed');
    }
    if (
        git(['rev-parse', '--show-toplevel'], destination.path) !== destination.path ||
        realpathSync(git(['rev-parse', '--absolute-git-dir'], destination.path)) !== destination.admin ||
        realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], destination.path)) !== commonDir
    ) {
        fail('lane:resume destination repository or working directory is redirected');
    }
    const stamp: [string, string][] = [
        ['extensions.worktreeConfig', 'true'],
        ['user.name', AUTHOR_BOT_COMMIT_NAME],
        ['user.email', AUTHOR_BOT_COMMIT_EMAIL],
        ['commit.gpgsign', 'false'],
    ];
    for (const [key, expected] of stamp) {
        const scope = key === 'extensions.worktreeConfig' ? '--local' : '--worktree';
        if (git(['config', scope, '--get', '--default', '', key], destination.path) !== expected) {
            fail('lane:resume destination lacks the native author App stamp');
        }
    }
    const modules = join(destination.path, 'node_modules');
    if (info(modules) !== undefined && !realpathSync(modules).startsWith(`${destination.path}/`)) {
        fail('lane:resume destination dependencies redirect outside the lane');
    }
    const statusArgs = ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=all'];
    const status = git(statusArgs, destination.path);
    if (status !== '') {
        fail('lane:resume destination must be clean and fresh');
    }
    const reflog = text(join(commonDir, 'logs', 'refs', 'heads', destination.branch));
    if (
        !reflog.startsWith(`${'0'.repeat(40)} ${destination.head} `) ||
        reflog.includes('\n') ||
        !reflog.endsWith('\tbranch: Created from origin/main')
    ) {
        fail('lane:resume destination must be an unused ordinary lane:open branch');
    }
    git(['merge-base', '--is-ancestor', destination.head, runtime.originCommit]);
    return checkout;
}

function observeLanes(request: ResumeRequest, runtime: ResumeRuntime, git: ResumeGit) {
    const commonDir = runtime.commonDir;
    if (request.from === request.lane || info(request.from) !== undefined) {
        fail('lane:resume requires a distinct absent source path');
    }
    identity(runtime.primaryRoot);
    if (realpathSync(join(runtime.primaryRoot, '.git')) !== commonDir) {
        fail('lane:resume common repository binding changed');
    }
    assertIdle(commonDir);
    if (
        info(join(commonDir, 'info', 'grafts')) !== undefined ||
        git(['for-each-ref', '--format=%(refname)', 'refs/replace/']) !== ''
    ) {
        fail('lane:resume refuses grafts or replacement objects');
    }
    const source = snapshotLane(request.from, request.issue, runtime, git);
    const destination = snapshotLane(request.lane, request.issue, runtime, git);
    if (source.head !== request.expectedHead || source.branch === destination.branch) {
        fail('lane:resume expected source head or distinct destination branch does not match');
    }
    const checkout = freshDestination(destination, runtime, git);
    const registered = git(['worktree', 'list', '--porcelain', '-z']);
    const sameIssue = registered
        .split('\0\0')
        .filter(Boolean)
        .filter((entry) => {
            const branchField = entry.split('\0').find((field) => field.startsWith('branch refs/heads/'));
            const branch = branchField?.slice('branch refs/heads/'.length) ?? '';
            return parseLaneBranch(branch)?.issue === request.issue;
        });
    if (
        sameIssue.length !== 2 ||
        !sameIssue.some((entry) => entry.startsWith(`worktree ${request.from}\0`)) ||
        !sameIssue.some((entry) => entry.startsWith(`worktree ${request.lane}\0`))
    ) {
        fail('lane:resume refuses competing same-issue lanes');
    }
    return { source, destination: { ...destination, checkout, base: destination.head } };
}

function admitResume(
    issue: number,
    comment: number,
    record: Record<string, JsonValue>,
    runtime: ResumeRuntime,
    git: ResumeGit
) {
    const commonDir = runtime.commonDir;
    const parent = join(commonDir, 'sourdaw-lane-resumptions');
    if (info(parent) === undefined) {
        mkdirSync(parent, { mode: 0o700 });
    }
    const directoryIdentity = identity(parent);
    if ((lstatSync(parent).mode & 0o077) !== 0) {
        fail('lane:resume receipt directory is not private');
    }
    const path = join(parent, `${issue}-${comment}.json`);
    const expected = `${canonicalJson(record)}\n`;
    if (info(path) !== undefined) {
        const bytes = regularBytes(path).toString('utf8');
        const stored: unknown = JSON.parse(bytes);
        if (
            (lstatSync(path).mode & 0o077) !== 0 ||
            !isJsonValue(stored) ||
            stored === null ||
            typeof stored !== 'object' ||
            Array.isArray(stored) ||
            typeof stored.sourcePin !== 'string' ||
            !/^[0-9a-f]{40}$/.test(stored.sourcePin) ||
            bytes !== `${canonicalJson({ ...record, sourcePin: stored.sourcePin })}\n`
        ) {
            fail('lane:resume receipt conflicts with current custody; preserve it for diagnosis');
        }
        git(['merge-base', '--is-ancestor', stored.sourcePin, runtime.originCommit]);
        if (identity(parent) !== directoryIdentity) {
            fail('lane:resume receipt directory changed during replay');
        }
        return { path, replay: true };
    }
    const temporary = `${path}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
        try {
            writeFileSync(fd, expected);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        linkSync(temporary, path);
    } finally {
        unlinkSync(temporary);
    }
    const directory = openSync(parent, constants.O_RDONLY);
    try {
        fsyncSync(directory);
    } finally {
        closeSync(directory);
    }
    if (identity(parent) !== directoryIdentity || regularBytes(path).toString('utf8') !== expected) {
        fail('lane:resume receipt readback changed; preserve partial evidence');
    }
    return { path, replay: false };
}

export function resumeLocal(runtime: ResumeRuntime) {
    const git = readOnlyGit(runtime);
    return {
        observe: (request: ResumeRequest) => observeLanes(request, runtime, git),
        admit: (issue: number, comment: number, record: Record<string, JsonValue>) =>
            admitResume(issue, comment, record, runtime, git),
    };
}
