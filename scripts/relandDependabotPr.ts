#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    GITHUB_HTTPS_REMOTE,
    REQUIRED_BASE_BRANCH,
    REQUIRED_REPOSITORY,
    parseJson,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
    tokenFreeGitEnv,
    trustedChildExecutable,
} from './githubAppIdentity.ts';
import {
    AUTHOR_MODEL_RULE,
    normalizeAuthorModel,
    openLane,
    shellPort as openLaneShellPort,
    type OpenLanePort,
} from './openLane.ts';
import {
    MAX_LANE_BRANCH_LENGTH,
    PR_STATE,
    TITLE_PATTERN,
    assertConventionalSubject,
    assertLaneSlug,
    fail,
    laneBranchName,
} from './prContract.ts';
import type { RestampResult } from './restampDependencyBump.ts';
import { createIsolatedGitDirectory, releaseIsolatedGitDirectory } from './tokenBearingChildPlacement.ts';

export const RELAND_DEPENDABOT_TYPES = ['build', 'fix'] as const;
export type RelandDependabotType = (typeof RELAND_DEPENDABOT_TYPES)[number];

export const RELAND_DEPENDABOT_USAGE =
    'usage: pnpm lane:reland-dependabot <pr-number> --model <model> [--type <build|fix>] [--slug <slug>] [--path <absolute-checkout-path>]';

const DEPENDABOT_LOGIN = 'dependabot[bot]';
const DEPENDABOT_USER_TYPE = 'Bot';
const DEPENDABOT_BRANCH_PREFIX = 'dependabot/';
const MAX_COMMIT_SUBJECT_LENGTH = 100;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;
const SHA1_HEX_PATTERN = /^[0-9a-f]{40}$/;
const GIT_HASH_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const COMMIT_MSG_CONVENTIONAL_PATTERN =
    /^(?:feat|fix|chore|docs|test|refactor|perf|build|ci)(?:\([a-z0-9,._/-]+\))?!?: .+/u;

const ALLOWED_DEPENDENCY_FILE_PATTERNS = [
    /^(?:server\/)?package\.json$/,
    /^pnpm-lock\.yaml$/,
    /^server\/package-lock\.json$/,
    /(?:^|\/)Cargo\.toml$/,
    /^Cargo\.lock$/,
] as const;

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

export type ParsedRelandDependabotArgs =
    | { help: true }
    | {
          help: false;
          prNumber: number;
          model: string;
          type: RelandDependabotType;
          slug?: string;
          path?: string;
      };

export type RelandDependabotOptions = {
    prNumber: number;
    model: string;
    type: RelandDependabotType;
    slug?: string;
    path?: string;
};

export type RelandDependabotResult = {
    prNumber: number;
    branch: string;
    lanePath: string;
    commitSha: string;
    subject: string;
    changedFiles: string[];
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
    listStagedFiles: (lanePath: string) => string[];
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

function assertRelandType(value: string): RelandDependabotType {
    if (value === 'build' || value === 'fix') {
        return value;
    }
    fail(`--type must be build or fix, got ${JSON.stringify(value)}`);
}

function parsePositivePullRequestNumber(token: string): number {
    if (!POSITIVE_INTEGER_PATTERN.test(token)) {
        fail(`<pr-number> must be a positive safe integer (${RELAND_DEPENDABOT_USAGE})`);
    }
    const parsed = Number(token);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        fail(`<pr-number> must be a positive safe integer (${RELAND_DEPENDABOT_USAGE})`);
    }
    return parsed;
}

export function parseRelandDependabotArgs(args: readonly string[]): ParsedRelandDependabotArgs {
    if (args.includes('--help')) {
        if (args.length !== 1 || args[0] !== '--help') {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    if (args.length === 0) {
        fail(RELAND_DEPENDABOT_USAGE);
    }

    let prNumber: number | undefined;
    let model: string | undefined;
    let type: RelandDependabotType | undefined;
    let slug: string | undefined;
    let path: string | undefined;

    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === undefined) {
            continue;
        }
        if (arg === '--model') {
            if (model !== undefined) {
                fail(`duplicate --model (${RELAND_DEPENDABOT_USAGE})`);
            }
            const token = args[index + 1];
            if (token === undefined || token.startsWith('--')) {
                fail(`--model requires the authoring model (${AUTHOR_MODEL_RULE})`);
            }
            model = normalizeAuthorModel(token);
            index += 1;
            continue;
        }
        if (arg === '--type') {
            if (type !== undefined) {
                fail(`duplicate --type (${RELAND_DEPENDABOT_USAGE})`);
            }
            const token = args[index + 1];
            if (token === undefined || token.startsWith('--')) {
                fail('--type requires build or fix');
            }
            type = assertRelandType(token);
            index += 1;
            continue;
        }
        if (arg === '--slug') {
            if (slug !== undefined) {
                fail(`duplicate --slug (${RELAND_DEPENDABOT_USAGE})`);
            }
            const token = args[index + 1];
            if (token === undefined || token.startsWith('--')) {
                fail('--slug requires a lowercase [a-z0-9-]+ lane slug');
            }
            assertLaneSlug(token);
            slug = token;
            index += 1;
            continue;
        }
        if (arg === '--path') {
            if (path !== undefined) {
                fail(`duplicate --path (${RELAND_DEPENDABOT_USAGE})`);
            }
            const token = args[index + 1];
            if (token === undefined || !isAbsolute(token)) {
                fail('--path requires an absolute checkout path');
            }
            path = token;
            index += 1;
            continue;
        }
        if (arg.startsWith('-')) {
            fail(`unknown option: ${arg}`);
        }
        if (prNumber !== undefined) {
            fail(`unexpected argument: ${arg} (${RELAND_DEPENDABOT_USAGE})`);
        }
        prNumber = parsePositivePullRequestNumber(arg);
    }

    if (prNumber === undefined) {
        fail(`<pr-number> is required (${RELAND_DEPENDABOT_USAGE})`);
    }
    if (model === undefined) {
        fail(`--model is required: ${AUTHOR_MODEL_RULE}`);
    }

    const effectiveType = type ?? 'build';
    if (slug !== undefined) {
        laneBranchName(effectiveType, undefined, slug);
    }

    return {
        help: false,
        prNumber,
        model,
        type: effectiveType,
        ...(slug !== undefined && { slug }),
        ...(path !== undefined && { path }),
    };
}

export function deriveDependabotLaneSlug(
    prNumber: number,
    headRefName: string,
    type: RelandDependabotType = 'build'
): string {
    const trimmedHead = headRefName.startsWith(DEPENDABOT_BRANCH_PREFIX)
        ? headRefName.slice(DEPENDABOT_BRANCH_PREFIX.length)
        : headRefName;
    const sanitizedTail = trimmedHead
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    const prefix = `dependabot-${prNumber}`;
    const rawSlug = sanitizedTail === '' ? `${prefix}-update` : `${prefix}-${sanitizedTail}`;
    const maxSlugLength = MAX_LANE_BRANCH_LENGTH - type.length - 1;
    const bounded = rawSlug.length <= maxSlugLength ? rawSlug : rawSlug.slice(0, maxSlugLength).replace(/-+$/g, '');
    const finalSlug = bounded === '' ? `${prefix}-update` : bounded;
    assertLaneSlug(finalSlug);
    laneBranchName(type, undefined, finalSlug);
    return finalSlug;
}

export function deriveDependabotCommitSubject(prTitle: string, type: RelandDependabotType): string {
    const cleaned = prTitle
        .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned === '') {
        fail('Dependabot pull-request title is empty');
    }

    let subject: string;
    if (TITLE_PATTERN.test(cleaned) && COMMIT_MSG_CONVENTIONAL_PATTERN.test(cleaned)) {
        subject = cleaned;
    } else {
        const normalizedSummary = cleaned.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
        subject = `${type}(deps): ${normalizedSummary}`;
    }

    // Check closing references before length truncation so a keyword past column 100 cannot slip through.
    assertConventionalSubject(subject, 'commit subject');
    if (subject.length > MAX_COMMIT_SUBJECT_LENGTH) {
        subject = subject.slice(0, MAX_COMMIT_SUBJECT_LENGTH).trimEnd();
    }
    assertConventionalSubject(subject, 'commit subject');
    return subject;
}

export function assertDependabotPullRequest(pr: DependabotPullRequest, expectedPrNumber: number): void {
    if (pr.number !== expectedPrNumber) {
        fail(`expected PR #${expectedPrNumber}, got #${pr.number}`);
    }
    if (pr.state.trim().toUpperCase() !== PR_STATE.OPEN) {
        fail(`PR #${expectedPrNumber} state must be ${PR_STATE.OPEN}, got ${JSON.stringify(pr.state)}`);
    }
    if (pr.mergedAt !== null) {
        fail(`PR #${expectedPrNumber} is already merged (${pr.mergedAt})`);
    }
    if (pr.baseRepo !== REQUIRED_REPOSITORY) {
        fail(
            `PR #${expectedPrNumber} base repository must be ${REQUIRED_REPOSITORY}, got ${JSON.stringify(pr.baseRepo)}`
        );
    }
    if (pr.baseRef !== REQUIRED_BASE_BRANCH) {
        fail(`PR #${expectedPrNumber} base branch must be ${REQUIRED_BASE_BRANCH}, got ${JSON.stringify(pr.baseRef)}`);
    }
    if (!pr.headRef.startsWith(DEPENDABOT_BRANCH_PREFIX)) {
        fail(
            `PR #${expectedPrNumber} head branch must start with ${DEPENDABOT_BRANCH_PREFIX}, got ${JSON.stringify(pr.headRef)}`
        );
    }
    if (pr.authorLogin !== DEPENDABOT_LOGIN || pr.authorType !== DEPENDABOT_USER_TYPE) {
        fail(
            `PR #${expectedPrNumber} author must be ${DEPENDABOT_LOGIN} (${DEPENDABOT_USER_TYPE}), got ${JSON.stringify(pr.authorLogin)} (${JSON.stringify(pr.authorType)})`
        );
    }
    if (!SHA1_HEX_PATTERN.test(pr.headSha)) {
        fail(
            `PR #${expectedPrNumber} head SHA must be a 40-character lowercase hexadecimal SHA, got ${JSON.stringify(pr.headSha)}`
        );
    }
}

export function parsePullRequestRestPayload(rawText: string, expectedPrNumber: number): DependabotPullRequest {
    const payload = parseJson<unknown>(rawText, `gh api pull request #${expectedPrNumber}`);
    if (!isRecord(payload)) {
        fail(`gh api pull request #${expectedPrNumber} returned a non-object payload`);
    }
    const base = isRecord(payload.base) ? payload.base : undefined;
    const baseRepo = base !== undefined && isRecord(base.repo) ? base.repo : undefined;
    const head = isRecord(payload.head) ? payload.head : undefined;
    const user = isRecord(payload.user) ? payload.user : undefined;

    if (
        typeof payload.number !== 'number' ||
        typeof payload.title !== 'string' ||
        typeof payload.state !== 'string' ||
        (payload.merged_at !== null && typeof payload.merged_at !== 'string') ||
        base === undefined ||
        typeof base.ref !== 'string' ||
        baseRepo === undefined ||
        typeof baseRepo.full_name !== 'string' ||
        head === undefined ||
        typeof head.ref !== 'string' ||
        typeof head.sha !== 'string' ||
        user === undefined ||
        typeof user.login !== 'string' ||
        typeof user.type !== 'string'
    ) {
        fail(`gh api pull request #${expectedPrNumber} returned an incomplete payload`);
    }

    return {
        number: payload.number,
        title: payload.title,
        state: payload.state,
        mergedAt: payload.merged_at,
        baseRepo: baseRepo.full_name,
        baseRef: base.ref,
        headRef: head.ref,
        headSha: head.sha,
        authorLogin: user.login,
        authorType: user.type,
    };
}

export function isAllowedDependencyFile(path: string): boolean {
    return ALLOWED_DEPENDENCY_FILE_PATTERNS.some((pattern) => pattern.test(path));
}

function hasRootNpmChanges(paths: readonly string[]): boolean {
    return paths.some((path) => path === 'pnpm-lock.yaml' || path === 'package.json');
}

function hasServerNpmChanges(paths: readonly string[]): boolean {
    return paths.some((path) => path === 'server/package.json' || path === 'server/package-lock.json');
}

function hasCargoChanges(paths: readonly string[]): boolean {
    return paths.some((path) => path === 'Cargo.lock' || /(?:^|\/)Cargo\.toml$/.test(path));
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
        if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
            const original = tokens[index + 1];
            if (original !== undefined && original !== '') {
                paths.add(original);
            }
            index += 1;
        }
    }
    return [...paths].sort();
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
    const gitEnv = tokenFreeGitEnv(process.env);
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
                '-c',
                'core.hooksPath=/dev/null',
                '-c',
                'core.fsmonitor=false',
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

export function shellPort(
    capture: typeof spawnCapture = spawnCapture,
    run: typeof spawnRun = spawnRun,
    cwd: string = process.cwd()
): RelandDependabotPort {
    const primaryRoot = resolvePrimaryRoot(
        (command, args, directory) => capture(command, args, { cwd: directory }),
        cwd
    );
    const openLanePort = openLaneShellPort(capture, run, cwd);
    const gitEnv = (): NodeJS.ProcessEnv => tokenFreeGitEnv(process.env);

    return {
        inspectPullRequest: (prNumber) => {
            const raw = capture('gh', ['api', `repos/${REQUIRED_REPOSITORY}/pulls/${prNumber}`], {
                cwd: primaryRoot,
            });
            return parsePullRequestRestPayload(raw, prNumber);
        },
        openLanePort,
        fetchPullRequestHead: (lanePath, prNumber, expectedHeadSha) => {
            fetchPullRequestHeadInIsolatedDir(lanePath, prNumber, expectedHeadSha, capture, run);
        },
        resolveMergeBase: (lanePath, headSha) => {
            const mergeBase = capture(
                'git',
                ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'merge-base', 'HEAD', headSha],
                { cwd: lanePath, env: gitEnv() }
            );
            if (!GIT_HASH_PATTERN.test(mergeBase)) {
                fail(`invalid merge-base SHA: ${JSON.stringify(mergeBase)}`);
            }
            return mergeBase;
        },
        hasDiff: (lanePath, mergeBase, headSha) => {
            const args = [
                '-c',
                'core.hooksPath=/dev/null',
                '-c',
                'core.fsmonitor=false',
                'diff',
                '--quiet',
                mergeBase,
                headSha,
            ];
            if (run === spawnRun) {
                const env = gitEnv();
                const result = spawnSync(trustedChildExecutable('git', env), args, {
                    cwd: lanePath,
                    env,
                    encoding: 'utf8',
                    shell: false,
                });
                if (result.error !== undefined) {
                    throw result.error;
                }
                if (result.status === 0) {
                    return false;
                }
                if (result.status === 1) {
                    return true;
                }
                fail(result.stderr.trim() || `git diff --quiet failed with exit ${String(result.status ?? 'signal')}`);
            }
            try {
                run('git', args, { cwd: lanePath, env: gitEnv() });
                return false;
            } catch (error) {
                if (isGitDiffExitOne(error)) {
                    return true;
                }
                throw error;
            }
        },
        listNonMergeCommits: (lanePath, mergeBase, headSha) => {
            const raw = capture(
                'git',
                [
                    '-c',
                    'core.hooksPath=/dev/null',
                    '-c',
                    'core.fsmonitor=false',
                    'rev-list',
                    '--reverse',
                    '--no-merges',
                    `${mergeBase}..${headSha}`,
                ],
                { cwd: lanePath, env: gitEnv() }
            );
            return raw
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => line !== '');
        },
        cherryPickNoCommit: (lanePath, commits) => {
            run(
                'git',
                [
                    '-c',
                    'core.hooksPath=/dev/null',
                    '-c',
                    'core.fsmonitor=false',
                    'cherry-pick',
                    '--no-commit',
                    ...commits,
                ],
                { cwd: lanePath, env: gitEnv() }
            );
        },
        resetMerge: (lanePath) => {
            run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'reset', '--merge'], {
                cwd: lanePath,
                env: gitEnv(),
            });
        },
        listStagedFiles: (lanePath) => {
            const raw = capture(
                'git',
                [
                    '-c',
                    'core.hooksPath=/dev/null',
                    '-c',
                    'core.fsmonitor=false',
                    'diff',
                    '--cached',
                    '--name-only',
                    '-z',
                ],
                { cwd: lanePath, env: gitEnv(), trim: false }
            );
            return raw.split('\0').filter((entry) => entry !== '');
        },
        hasRootNodeModules: (lanePath) => existsSync(join(lanePath, 'node_modules')),
        prepareRootNpm: (lanePath) => {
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
                { cwd: lanePath }
            );
        },
        prepareServerNpm: (lanePath) => {
            run('npm', ['ci', '--ignore-scripts'], { cwd: join(lanePath, 'server') });
        },
        prepareCargo: (lanePath) => {
            run('cargo', ['fetch', '--locked'], { cwd: lanePath });
        },
        restampDependencyBump: (lanePath) => {
            if (run === spawnRun) {
                const result = spawnSync(
                    trustedChildExecutable('node', process.env),
                    ['scripts/restampDependencyBump.ts'],
                    {
                        cwd: lanePath,
                        encoding: 'utf8',
                        shell: false,
                        maxBuffer: 64 * 1024 * 1024,
                    }
                );
                if (result.error !== undefined) {
                    throw result.error;
                }
                const output = [result.stdout, result.stderr]
                    .filter((text) => text !== undefined && text.trim() !== '')
                    .join('\n');
                return { ok: result.status === 0, output };
            }
            try {
                run('node', ['scripts/restampDependencyBump.ts'], { cwd: lanePath });
                return { ok: true, output: '' };
            } catch (error) {
                return { ok: false, output: error instanceof Error ? error.message : String(error) };
            }
        },
        checkReleaseInventory: (lanePath) => {
            run('node', ['scripts/checkReleaseInventory.ts'], { cwd: lanePath });
        },
        listChangedFiles: (lanePath) => {
            const raw = capture(
                'git',
                [
                    '-c',
                    'core.hooksPath=/dev/null',
                    '-c',
                    'core.fsmonitor=false',
                    'status',
                    '--porcelain=v1',
                    '-z',
                    '--untracked-files=all',
                ],
                { cwd: lanePath, env: gitEnv(), trim: false }
            );
            return parsePorcelainStatusPaths(raw);
        },
        commitChanges: (lanePath, paths, subject) => {
            run('node', ['scripts/gitCheckpoint.ts', 'add', '--', ...paths], { cwd: lanePath });
            run('node', ['scripts/gitCheckpoint.ts', 'commit', '-m', subject], { cwd: lanePath });
            return capture('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: lanePath, env: gitEnv() });
        },
        log: (message) => {
            console.log(message);
        },
    };
}

export function relandDependabotPr(
    options: RelandDependabotOptions,
    port: RelandDependabotPort
): RelandDependabotResult {
    const pr = port.inspectPullRequest(options.prNumber);
    assertDependabotPullRequest(pr, options.prNumber);

    const slug = options.slug ?? deriveDependabotLaneSlug(pr.number, pr.headRef, options.type);
    if (options.slug !== undefined) {
        assertLaneSlug(slug);
    }
    const branch = laneBranchName(options.type, undefined, slug);
    const subject = deriveDependabotCommitSubject(pr.title, options.type);

    const lanePath = openLane(options.type, undefined, slug, options.model, port.openLanePort, undefined, options.path);

    port.fetchPullRequestHead(lanePath, pr.number, pr.headSha);
    const mergeBase = port.resolveMergeBase(lanePath, pr.headSha);
    if (!port.hasDiff(lanePath, mergeBase, pr.headSha)) {
        fail(`Dependabot PR #${pr.number} (${pr.headSha}) introduces no changes relative to merge-base ${mergeBase}`);
    }
    const commits = port.listNonMergeCommits(lanePath, mergeBase, pr.headSha);
    if (commits.length === 0) {
        fail(`Dependabot PR #${pr.number} (${pr.headSha}) has no non-merge commits to cherry-pick`);
    }

    try {
        port.cherryPickNoCommit(lanePath, commits);
    } catch (error) {
        try {
            port.resetMerge(lanePath);
        } catch {
            // Preserve the original cherry-pick error when reporting manual resolution steps.
        }
        const detail = error instanceof Error ? error.message : String(error);
        fail(
            `cherry-pick failed for Dependabot PR #${pr.number} (${pr.headSha}) in ${lanePath}: ${detail}\n` +
                `To resolve manually:\n` +
                `  1. cd ${lanePath}\n` +
                `  2. Apply or resolve the dependency bump from PR #${pr.number} (${pr.headSha})\n` +
                `  3. Run pnpm release:restamp && pnpm test:release-inventory\n` +
                `  4. Commit via node scripts/gitCheckpoint.ts add -- <paths> and commit -m ${JSON.stringify(subject)}`
        );
    }

    const stagedFiles = port.listStagedFiles(lanePath);
    if (stagedFiles.length === 0) {
        fail(`Dependabot PR #${pr.number} (${pr.headSha}) produced no staged files in ${lanePath}`);
    }
    const unexpectedFiles = stagedFiles.filter((file) => !isAllowedDependencyFile(file));
    if (unexpectedFiles.length > 0) {
        fail(
            `Dependabot PR #${pr.number} modified unexpected non-dependency files in ${lanePath}: ${unexpectedFiles.join(', ')}`
        );
    }

    if (hasRootNpmChanges(stagedFiles) || !port.hasRootNodeModules(lanePath)) {
        port.prepareRootNpm(lanePath);
    }
    if (hasServerNpmChanges(stagedFiles)) {
        port.prepareServerNpm(lanePath);
    }
    if (hasCargoChanges(stagedFiles)) {
        port.prepareCargo(lanePath);
    }

    const restampResult = port.restampDependencyBump(lanePath);
    if (!restampResult.ok) {
        fail(
            `restampDependencyBump failed in ${lanePath}:\n${restampResult.output.trim()}\n` +
                `Resolve the remaining release-inventory or dependency-license issues manually in ${lanePath} before committing.`
        );
    }

    try {
        port.checkReleaseInventory(lanePath);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        fail(
            `checkReleaseInventory failed in ${lanePath}: ${detail}\n` +
                `Inspect the release inventory diagnostics in ${lanePath} before committing.`
        );
    }

    const changedFiles = port.listChangedFiles(lanePath);
    if (changedFiles.length === 0) {
        fail(`no changed files to commit in ${lanePath}`);
    }
    const commitSha = port.commitChanges(lanePath, changedFiles, subject);

    port.log(`committed ${commitSha} on ${branch} in ${lanePath}`);
    port.log('next steps (run publish/deliver/supersede from the protected primary checkout):');
    port.log(`  1. If breaking API bump, run pnpm typecheck and affected tests in ${lanePath}`);
    port.log(
        `  2. pnpm lane:publish --lane ${lanePath} --summary "Re-land Dependabot PR #${pr.number} with restamped release digests" --test "pnpm test:release-inventory && pnpm test:project-license"`
    );
    port.log(
        '  3. Run Gate + blind review (pnpm review:prepare <new-pr> -> blind review -> pnpm review:publish <new-pr>)'
    );
    port.log('  4. pnpm deliver <new-pr>');
    port.log(
        `  5. pnpm pr:supersede ${pr.number} --head ${pr.headSha} --replacement <merged-pr> --lineage <lineage-json>`
    );

    return {
        prNumber: pr.number,
        branch,
        lanePath,
        commitSha,
        subject,
        changedFiles,
    };
}

export function runCli(
    argv: readonly string[],
    createPort: (cwd: string) => RelandDependabotPort = (cwd) => shellPort(spawnCapture, spawnRun, cwd),
    cwd: string = process.cwd()
): number {
    try {
        const parsed = parseRelandDependabotArgs(argv);
        if (parsed.help) {
            console.log(RELAND_DEPENDABOT_USAGE.replace('usage:', 'Usage:'));
            return 0;
        }
        relandDependabotPr(
            {
                prNumber: parsed.prNumber,
                model: parsed.model,
                type: parsed.type,
                ...(parsed.slug !== undefined && { slug: parsed.slug }),
                ...(parsed.path !== undefined && { path: parsed.path }),
            },
            createPort(cwd)
        );
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        return 1;
    }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
    process.exit(runCli(process.argv.slice(2)));
}
