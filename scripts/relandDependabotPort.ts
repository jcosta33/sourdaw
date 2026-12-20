import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import {
    GITHUB_HTTPS_REMOTE,
    REQUIRED_REPOSITORY,
    githubAuthorizationGitEnv,
    parseJson,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
    tokenFreeGitEnv,
    trustedChildExecutable,
} from './githubAppIdentity.ts';
import { shellPort as openLaneShellPort } from './openLane.ts';
import { fail } from './prContract.ts';
import { createIsolatedGitDirectory, releaseIsolatedGitDirectory } from './tokenBearingChildPlacement.ts';

import type { OpenLanePort } from './openLane.ts';
import type { RestampResult } from './restampDependencyBump.ts';

const GIT_HASH_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_SAFE_CONFIG_FLAGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;
const RAW_STAGED_ENTRY_PATTERN = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z][0-9]*)$/u;

export type StagedDiffEntry = {
    oldMode: string;
    newMode: string;
    status: string;
    path: string;
    oldPath?: string;
};

function isolatedGitEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return tokenFreeGitEnv(
        githubAuthorizationGitEnv(extraEnv === undefined ? process.env : { ...process.env, ...extraEnv })
    );
}

export type DependabotPullRequest = {
    number: number;
    title: string;
    state: string;
    mergedAt: string | null;
    baseRepo: string;
    baseRef: string;
    headRef: string;
    headSha: string;
    authorLogin: string;
    authorType: string;
};

export type RelandDependabotPort = {
    inspectPullRequest: (prNumber: number) => DependabotPullRequest;
    openLanePort: OpenLanePort;
    fetchPullRequestHead: (lanePath: string, prNumber: number, expectedHeadSha: string) => void;
    resolveMergeBase: (lanePath: string, headSha: string) => string;
    hasDiff: (lanePath: string, mergeBase: string, headSha: string) => boolean;
    listNonMergeCommits: (lanePath: string, mergeBase: string, headSha: string) => string[];
    cherryPickNoCommit: (lanePath: string, commits: readonly string[]) => void;
    resetMerge: (lanePath: string) => void;
    listStagedEntries: (lanePath: string) => StagedDiffEntry[];
    readHeadFile: (lanePath: string, path: string) => string;
    readStagedFile: (lanePath: string, path: string) => string;
    hasRootNodeModules: (lanePath: string) => boolean;
    prepareRootNpm: (lanePath: string) => void;
    prepareServerNpm: (lanePath: string) => void;
    prepareCargo: (lanePath: string) => void;
    restampDependencyBump: (lanePath: string) => RestampResult;
    checkReleaseInventory: (lanePath: string) => void;
    listChangedFiles: (lanePath: string) => string[];
    commitChanges: (lanePath: string, paths: readonly string[], subject: string) => string;
    log: (message: string) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function incompletePayload(expectedPrNumber: number): never {
    fail(`gh api pull request #${expectedPrNumber} returned an incomplete payload`);
}

function requireRecord(value: unknown, expectedPrNumber: number): Record<string, unknown> {
    return isRecord(value) ? value : incompletePayload(expectedPrNumber);
}

function requireString(record: Record<string, unknown>, key: string, expectedPrNumber: number): string {
    const value = record[key];
    return typeof value === 'string' ? value : incompletePayload(expectedPrNumber);
}

export function parsePullRequestRestPayload(rawText: string, expectedPrNumber: number): DependabotPullRequest {
    const payload = parseJson<unknown>(rawText, `gh api pull request #${expectedPrNumber}`);
    if (!isRecord(payload)) {
        fail(`gh api pull request #${expectedPrNumber} returned a non-object payload`);
    }
    if (typeof payload.number !== 'number') {
        incompletePayload(expectedPrNumber);
    }
    if (payload.merged_at !== null && typeof payload.merged_at !== 'string') {
        incompletePayload(expectedPrNumber);
    }
    const base = requireRecord(payload.base, expectedPrNumber);
    const baseRepo = requireRecord(base.repo, expectedPrNumber);
    const head = requireRecord(payload.head, expectedPrNumber);
    const user = requireRecord(payload.user, expectedPrNumber);

    return {
        number: payload.number,
        title: requireString(payload, 'title', expectedPrNumber),
        state: requireString(payload, 'state', expectedPrNumber),
        mergedAt: payload.merged_at,
        baseRepo: requireString(baseRepo, 'full_name', expectedPrNumber),
        baseRef: requireString(base, 'ref', expectedPrNumber),
        headRef: requireString(head, 'ref', expectedPrNumber),
        headSha: requireString(head, 'sha', expectedPrNumber),
        authorLogin: requireString(user, 'login', expectedPrNumber),
        authorType: requireString(user, 'type', expectedPrNumber),
    };
}

export function parsePorcelainStatusPaths(output: string): string[] {
    const tokens = output.split('\0');
    const paths = new Set<string>();
    for (let index = 0; index < tokens.length; index += 1) {
        const entry = tokens[index];
        if (entry === undefined || entry === '') {
            continue;
        }
        if (entry.length < 4 || entry[2] !== ' ') {
            fail(`unreadable git status entry: ${JSON.stringify(entry)}`);
        }
        const status = entry.slice(0, 2);
        const path = entry.slice(3);
        if (path !== '') {
            paths.add(path);
        }
        if (status.includes('R') || status.includes('C')) {
            const original = tokens[index + 1];
            if (original !== undefined && original !== '') {
                paths.add(original);
            }
            index += 1;
        }
    }
    return [...paths].sort();
}

export function parseRawStagedEntries(output: string): StagedDiffEntry[] {
    if (output === '') {
        return [];
    }
    if (!output.endsWith('\0')) {
        fail(`unreadable staged diff output (missing NUL terminator): ${JSON.stringify(output)}`);
    }
    const tokens = output.split('\0');
    const entries: StagedDiffEntry[] = [];
    let index = 0;
    while (index < tokens.length - 1) {
        const metadata = tokens[index];
        const match = metadata === undefined ? null : RAW_STAGED_ENTRY_PATTERN.exec(metadata);
        if (match === null) {
            fail(`unreadable staged diff metadata: ${JSON.stringify(metadata)}`);
        }
        const oldMode = match[1];
        const newMode = match[2];
        const status = match[3];
        const firstPath = tokens[index + 1];
        if (
            oldMode === undefined ||
            newMode === undefined ||
            status === undefined ||
            index + 1 >= tokens.length - 1 ||
            firstPath === undefined ||
            firstPath === ''
        ) {
            fail(`truncated staged diff entry after ${JSON.stringify(metadata)}`);
        }
        index += 2;
        if (status.startsWith('R') || status.startsWith('C')) {
            const secondPath = tokens[index];
            if (index >= tokens.length - 1 || secondPath === undefined || secondPath === '') {
                fail(`truncated staged rename/copy entry after ${JSON.stringify(metadata)}`);
            }
            index += 1;
            entries.push({ oldMode, newMode, status, oldPath: firstPath, path: secondPath });
            continue;
        }
        entries.push({ oldMode, newMode, status, path: firstPath });
    }
    return entries;
}

function isolatedFetchConfig(objectFormat: 'sha1' | 'sha256'): string {
    const lines = [
        '[core]',
        `\trepositoryformatversion = ${objectFormat === 'sha1' ? '0' : '1'}`,
        '\tbare = true',
        '\tlogAllRefUpdates = false',
        '[gc]',
        '\tauto = 0',
        '[maintenance]',
        '\tauto = false',
        '[fetch]',
        '\twriteCommitGraph = false',
    ];
    if (objectFormat === 'sha256') {
        lines.push('[extensions]', '\tobjectFormat = sha256');
    }
    return `${lines.join('\n')}\n`;
}

function removeIsolatedDirSafely(gitDir: string): void {
    const objectsLink = join(gitDir, 'objects');
    try {
        if (lstatSync(objectsLink).isSymbolicLink()) {
            unlinkSync(objectsLink);
        }
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
            throw error;
        }
    }
    rmSync(gitDir, { recursive: true, force: true });
}

function fetchPullRequestHeadInIsolatedDir(
    lanePath: string,
    prNumber: number,
    expectedHeadSha: string,
    capture: typeof spawnCapture,
    run: typeof spawnRun
): void {
    const gitEnv = isolatedGitEnv();
    const objects = capture('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], {
        cwd: lanePath,
        env: gitEnv,
    });
    if (!isAbsolute(objects)) {
        fail('lane object store did not resolve to an absolute path');
    }
    const objectFormat = capture('git', ['rev-parse', '--show-object-format'], {
        cwd: lanePath,
        env: gitEnv,
    });
    if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
        fail(`unsupported repository object format: ${objectFormat}`);
    }

    const tmpGitDir = createIsolatedGitDirectory();
    try {
        writeFileSync(join(tmpGitDir, 'config'), isolatedFetchConfig(objectFormat), { mode: 0o600 });
        writeFileSync(join(tmpGitDir, 'HEAD'), 'ref: refs/heads/main\n', { mode: 0o600 });
        mkdirSync(join(tmpGitDir, 'refs', 'heads'), { recursive: true });
        mkdirSync(join(tmpGitDir, 'refs', 'tags'), { recursive: true });
        symlinkSync(objects, join(tmpGitDir, 'objects'), 'dir');

        run(
            'git',
            [
                `--git-dir=${tmpGitDir}`,
                ...GIT_SAFE_CONFIG_FLAGS,
                '-c',
                'credential.helper=',
                'fetch',
                '--no-tags',
                '--no-write-fetch-head',
                GITHUB_HTTPS_REMOTE,
                `+refs/pull/${prNumber}/head:refs/heads/dependabot-pr`,
            ],
            { cwd: lanePath, env: gitEnv }
        );

        const fetchedSha = capture(
            'git',
            [`--git-dir=${tmpGitDir}`, 'rev-parse', '--verify', 'refs/heads/dependabot-pr^{commit}'],
            { cwd: lanePath, env: gitEnv }
        );
        if (fetchedSha !== expectedHeadSha) {
            fail(`fetched refs/pull/${prNumber}/head resolved to ${fetchedSha}, expected ${expectedHeadSha}`);
        }
    } finally {
        releaseIsolatedGitDirectory(tmpGitDir);
        removeIsolatedDirSafely(tmpGitDir);
    }
}

function isGitDiffExitOne(error: unknown): boolean {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) {
        return true;
    }
    return error instanceof Error && /failed with exit 1(?:$|[:\s])/.test(error.message);
}

function runHasDiff(lanePath: string, mergeBase: string, headSha: string, run: typeof spawnRun): boolean {
    const args = [...GIT_SAFE_CONFIG_FLAGS, 'diff', '--quiet', mergeBase, headSha];
    const env = isolatedGitEnv();
    if (run === spawnRun) {
        const result = spawnSync(trustedChildExecutable('git', env), args, {
            cwd: lanePath,
            env,
            encoding: 'utf8',
            shell: false,
        });
        if (result.error !== undefined) {
            throw result.error;
        }
        if (result.status === 0 || result.status === 1) {
            return result.status === 1;
        }
        fail(result.stderr.trim() || `git diff --quiet failed with exit ${String(result.status ?? 'signal')}`);
    }
    try {
        run('git', args, { cwd: lanePath, env });
        return false;
    } catch (error) {
        if (isGitDiffExitOne(error)) {
            return true;
        }
        throw error;
    }
}

function runRestampChild(lanePath: string, run: typeof spawnRun): RestampResult {
    const env = isolatedGitEnv();
    if (run === spawnRun) {
        const result = spawnSync(trustedChildExecutable('node', process.env), ['scripts/restampDependencyBump.ts'], {
            cwd: lanePath,
            env,
            encoding: 'utf8',
            shell: false,
            maxBuffer: 64 * 1024 * 1024,
        });
        if (result.error !== undefined) {
            throw result.error;
        }
        const output = [result.stdout, result.stderr].filter((text) => text.trim() !== '').join('\n');
        return { ok: result.status === 0, output };
    }
    try {
        run('node', ['scripts/restampDependencyBump.ts'], { cwd: lanePath, env });
        return { ok: true, output: '' };
    } catch (error) {
        return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
}

function resolveMergeBaseInLane(lanePath: string, headSha: string, capture: typeof spawnCapture): string {
    const mergeBase = capture('git', [...GIT_SAFE_CONFIG_FLAGS, 'merge-base', 'HEAD', headSha], {
        cwd: lanePath,
        env: isolatedGitEnv(),
    });
    if (!GIT_HASH_PATTERN.test(mergeBase)) {
        fail(`invalid merge-base SHA: ${JSON.stringify(mergeBase)}`);
    }
    return mergeBase;
}

function listNonMergeCommitsInLane(
    lanePath: string,
    mergeBase: string,
    headSha: string,
    capture: typeof spawnCapture
): string[] {
    const raw = capture(
        'git',
        [...GIT_SAFE_CONFIG_FLAGS, 'rev-list', '--reverse', '--no-merges', `${mergeBase}..${headSha}`],
        { cwd: lanePath, env: isolatedGitEnv() }
    );
    return raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '');
}

function prepareRootNpmInLane(lanePath: string, run: typeof spawnRun): void {
    run(
        'node',
        [
            'scripts/resourceGuard.ts',
            '--profile',
            'focused',
            '--max-rss-mib',
            '2304',
            '--',
            'pnpm',
            'install',
            '--frozen-lockfile',
            '--ignore-scripts',
        ],
        { cwd: lanePath, env: isolatedGitEnv() }
    );
}

function prepareServerNpmInLane(lanePath: string, run: typeof spawnRun): void {
    run(
        'node',
        [
            'scripts/resourceGuard.ts',
            '--profile',
            'focused',
            '--max-rss-mib',
            '2048',
            '--',
            'npm',
            '--prefix',
            'server',
            'ci',
            '--ignore-scripts',
        ],
        { cwd: lanePath, env: isolatedGitEnv() }
    );
}

function prepareCargoInLane(lanePath: string, run: typeof spawnRun): void {
    run(
        'node',
        [
            'scripts/resourceGuard.ts',
            '--profile',
            'focused',
            '--max-rss-mib',
            '2048',
            '--',
            'cargo',
            'fetch',
            '--locked',
        ],
        { cwd: lanePath, env: isolatedGitEnv() }
    );
}

function listStagedEntriesInLane(lanePath: string, capture: typeof spawnCapture): StagedDiffEntry[] {
    const raw = capture('git', [...GIT_SAFE_CONFIG_FLAGS, 'diff', '--cached', '--raw', '--no-renames', '-z'], {
        cwd: lanePath,
        env: isolatedGitEnv(),
        trim: false,
    });
    return parseRawStagedEntries(raw);
}

function readGitObjectInLane(lanePath: string, spec: string, capture: typeof spawnCapture): string {
    return capture('git', [...GIT_SAFE_CONFIG_FLAGS, 'show', spec], {
        cwd: lanePath,
        env: isolatedGitEnv(),
        trim: false,
    });
}

function commitChangesInLane(
    lanePath: string,
    paths: readonly string[],
    subject: string,
    capture: typeof spawnCapture,
    run: typeof spawnRun
): string {
    const env = isolatedGitEnv();
    run('node', ['scripts/gitCheckpoint.ts', 'add', '--', ...paths], { cwd: lanePath, env });
    run('node', ['scripts/gitCheckpoint.ts', 'commit', '-m', subject], { cwd: lanePath, env });
    return capture('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: lanePath,
        env,
    });
}

export function shellPort(
    capture: typeof spawnCapture = spawnCapture,
    run: typeof spawnRun = spawnRun,
    cwd: string = process.cwd()
): RelandDependabotPort {
    const primaryRoot = resolvePrimaryRoot(
        (command, args, directory) => capture(command, args, { cwd: directory, env: isolatedGitEnv() }),
        cwd
    );
    const isolatedCapture: typeof spawnCapture = (command, args, options) => {
        if (command === 'git') {
            return capture(command, args, { ...options, env: isolatedGitEnv(options?.env) });
        }
        return capture(command, args, options);
    };
    const isolatedRun: typeof spawnRun = (command, args, options) => {
        if (command === 'git') {
            run(command, args, { ...options, env: isolatedGitEnv(options?.env) });
            return;
        }
        run(command, args, options);
    };
    const openLanePort = openLaneShellPort(isolatedCapture, isolatedRun, cwd);

    return {
        inspectPullRequest: (prNumber) => {
            const raw = capture('gh', ['api', `repos/${REQUIRED_REPOSITORY}/pulls/${prNumber}`], { cwd: primaryRoot });
            return parsePullRequestRestPayload(raw, prNumber);
        },
        openLanePort,
        fetchPullRequestHead: (lanePath, prNumber, expectedHeadSha) => {
            fetchPullRequestHeadInIsolatedDir(lanePath, prNumber, expectedHeadSha, capture, run);
        },
        resolveMergeBase: (lanePath, headSha) => resolveMergeBaseInLane(lanePath, headSha, capture),
        hasDiff: (lanePath, mergeBase, headSha) => runHasDiff(lanePath, mergeBase, headSha, run),
        listNonMergeCommits: (lanePath, mergeBase, headSha) =>
            listNonMergeCommitsInLane(lanePath, mergeBase, headSha, capture),
        cherryPickNoCommit: (lanePath, commits) => {
            run('git', [...GIT_SAFE_CONFIG_FLAGS, 'cherry-pick', '--no-commit', ...commits], {
                cwd: lanePath,
                env: isolatedGitEnv(),
            });
        },
        resetMerge: (lanePath) => {
            const env = isolatedGitEnv();
            run('git', [...GIT_SAFE_CONFIG_FLAGS, 'cherry-pick', '--quit'], { cwd: lanePath, env });
            run('git', [...GIT_SAFE_CONFIG_FLAGS, 'reset', '--merge'], { cwd: lanePath, env });
        },
        listStagedEntries: (lanePath) => listStagedEntriesInLane(lanePath, capture),
        readHeadFile: (lanePath, path) => readGitObjectInLane(lanePath, `HEAD:${path}`, capture),
        readStagedFile: (lanePath, path) => readGitObjectInLane(lanePath, `:${path}`, capture),
        hasRootNodeModules: (lanePath) => existsSync(join(lanePath, 'node_modules')),
        prepareRootNpm: (lanePath) => prepareRootNpmInLane(lanePath, run),
        prepareServerNpm: (lanePath) => prepareServerNpmInLane(lanePath, run),
        prepareCargo: (lanePath) => prepareCargoInLane(lanePath, run),
        restampDependencyBump: (lanePath) => runRestampChild(lanePath, run),
        checkReleaseInventory: (lanePath) => {
            run('node', ['scripts/checkReleaseInventory.ts'], { cwd: lanePath, env: isolatedGitEnv() });
        },
        listChangedFiles: (lanePath) => {
            const raw = capture(
                'git',
                [...GIT_SAFE_CONFIG_FLAGS, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
                { cwd: lanePath, env: isolatedGitEnv(), trim: false }
            );
            return parsePorcelainStatusPaths(raw);
        },
        commitChanges: (lanePath, paths, subject) => commitChangesInLane(lanePath, paths, subject, capture, run),
        log: (message) => {
            console.log(message);
        },
    };
}
