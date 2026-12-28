import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { trustedDeliveryGitEnv } from './deliveryGit.ts';
import { FILTER_ESLINT_TARGETS_FLAG, isLintSourcePath } from './lintTargets.ts';
import { canonicalPath, fail } from './prContract.ts';
import { parseWorktrees } from './removeLane.ts';
import { artifactStorageRootFor, type StorageRootFilesystem } from './resourceGuardDisk.ts';

export const MERGED_TREE_TYPECHECK_SCRIPTS = [
    'typecheck',
    'typecheck:test',
    'typecheck:scripts',
    'typecheck:e2e',
    'typecheck:electron',
] as const;

export type MergedTreeTypecheckScript = (typeof MERGED_TREE_TYPECHECK_SCRIPTS)[number];

const UNIT_SPEC_PATTERN = /\.(?:spec|test)\.(?:[cm]?[jt]sx?)$/u;
const E2E_SPEC_PATTERN = /\.e2e\.spec\./u;

const EXCLUDED_ROOT_PREFIXES = [
    'dist/',
    'electron/out/',
    'server/',
    '.agents/worktrees/',
    '.agents/review-worktrees/',
    'tests/e2e/',
    'node_modules/',
    '.git/',
] as const;

const EXCLUDED_SEGMENT_MARKERS = ['/node_modules/', '/.git/'] as const;

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const OUTPUT_SUMMARY_MAX_CHARS = 1600;
const REFUSAL_SPEC_LIMIT = 10;
const TEMP_DIR_PREFIX = 'sourdaw-deliver-stale-base-';
const POSIX_SYSTEM_PATH_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'] as const;

/**
 * Matches POSIX repo-relative paths collected by the root Vitest unit suite (`vite.config.ts`
 * `test.exclude` plus `vitest/config` `configDefaults.exclude`).
 */
export function isRunnableVitestUnitSpec(repoPath: string): boolean {
    if (!UNIT_SPEC_PATTERN.test(repoPath) || E2E_SPEC_PATTERN.test(repoPath)) {
        return false;
    }
    if (EXCLUDED_ROOT_PREFIXES.some((prefix) => repoPath.startsWith(prefix))) {
        return false;
    }
    return !EXCLUDED_SEGMENT_MARKERS.some((marker) => repoPath.includes(marker));
}

export type StaleBaseSpecPlan =
    | {
          status: 'current-base';
          mainOid: string;
          mergeBase: string;
          specs: readonly string[];
          lintFiles: readonly string[];
          typecheckScripts: readonly MergedTreeTypecheckScript[];
      }
    | {
          status: 'run';
          mainOid: string;
          mergeBase: string;
          specs: readonly string[];
          lintFiles: readonly string[];
          typecheckScripts: readonly MergedTreeTypecheckScript[];
      };

export function planStaleBaseSpecCheck(
    gitCapture: (args: string[]) => string,
    mainRef: string,
    headRefOid: string
): StaleBaseSpecPlan {
    const mainOid = gitCapture(['rev-parse', '--verify', `${mainRef}^{commit}`]).trim();
    const mergeBase = gitCapture(['merge-base', mainOid, headRefOid]).trim();
    if (mergeBase === mainOid) {
        return { status: 'current-base', mainOid, mergeBase, specs: [], lintFiles: [], typecheckScripts: [] };
    }

    // Do not trim NUL-delimited output; trailing NUL belongs to the diff stream.
    const rawChanged = gitCapture(['diff', '--name-only', '-z', '--diff-filter=ACMR', mergeBase, headRefOid]);
    const changed = rawChanged.split('\0').filter((entry) => entry.length > 0);
    const specs = [...new Set(changed.filter((entry) => isRunnableVitestUnitSpec(entry)))].sort();
    const lintFiles = [...new Set(changed.filter((entry) => isLintSourcePath(entry)))].sort();
    return {
        status: 'run',
        mainOid,
        mergeBase,
        specs,
        lintFiles,
        typecheckScripts: MERGED_TREE_TYPECHECK_SCRIPTS,
    };
}

export type StaleBaseSpecRunResult =
    | { status: 'passed' }
    | { status: 'install-failed' | 'specs-failed' | 'typecheck-failed' | 'lint-failed'; detail: string };

export type StaleBaseSpecRunContext = {
    worktreeDir: string;
    primaryRoot: string;
    specs: readonly string[];
};

export type StaleBaseCheckRunContext = StaleBaseSpecRunContext & {
    lintFiles: readonly string[];
    typecheckScripts: readonly MergedTreeTypecheckScript[];
};

export type StaleBaseSpecVerification =
    | {
          status: 'skipped-current-base' | 'skipped-already-verified' | 'passed';
          mainOid: string;
          mergeBase: string;
          specs: readonly string[];
          lintFiles: readonly string[];
          typecheckScripts: readonly MergedTreeTypecheckScript[];
      }
    | {
          status: 'merge-conflict' | 'install-failed' | 'specs-failed' | 'typecheck-failed' | 'lint-failed';
          mainOid: string;
          mergeBase: string;
          specs: readonly string[];
          lintFiles: readonly string[];
          typecheckScripts: readonly MergedTreeTypecheckScript[];
          detail: string;
      };

export type VerifyStaleBaseSpecsOptions = {
    primaryRoot: string;
    mainRef: string;
    headRefOid: string;
    alreadyVerified?: ReadonlySet<string>;
    gitCapture?: (args: string[]) => string;
    runChecks?: (context: StaleBaseCheckRunContext) => StaleBaseSpecRunResult;
    storageFilesystem?: StorageRootFilesystem;
};

type StaleBaseSpecPort = {
    verifyStaleBaseSpecs: (headRefOid: string, alreadyVerified?: ReadonlySet<string>) => StaleBaseSpecVerification;
    log: (message: string) => void;
};

function summarizeOutput(stderr: string, stdout: string, fallback: string): string {
    const combined = [stderr.trim(), stdout.trim()].filter((part) => part.length > 0).join('\n');
    if (combined.length === 0) {
        return fallback;
    }
    if (combined.length <= OUTPUT_SUMMARY_MAX_CHARS) {
        return combined;
    }
    return `...${combined.slice(combined.length - OUTPUT_SUMMARY_MAX_CHARS)}`;
}

function spawnGit(cwd: string, args: string[]) {
    return spawnSync('git', args, {
        cwd,
        env: trustedDeliveryGitEnv(),
        encoding: 'utf8',
        shell: false,
        maxBuffer: MAX_BUFFER_BYTES,
    });
}

function captureGit(cwd: string, args: string[]): string {
    const result = spawnGit(cwd, args);
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        const detail = summarizeOutput(
            result.stderr,
            result.stdout,
            `git ${args[0] ?? ''} exited ${result.status ?? 'signal'}`
        );
        throw new Error(`git ${args[0] ?? ''} failed: ${detail}`);
    }
    return result.stdout;
}

function safePathArgument(path: string): string {
    return path.startsWith('-') ? `./${path}` : path;
}

export function buildGuardedVitestArgs(guardScript: string, specs: readonly string[]): string[] {
    return [guardScript, '--profile', 'focused', '--', 'pnpm', 'exec', 'vitest', 'run', ...specs.map(safePathArgument)];
}

export function buildGuardedTypecheckArgs(guardScript: string, script: MergedTreeTypecheckScript): string[] {
    return [guardScript, '--profile', 'focused', '--', 'pnpm', script];
}

export function buildGuardedLintArgs(guardScript: string, files: readonly string[]): string[] {
    return [
        guardScript,
        '--profile',
        'focused',
        '--',
        'pnpm',
        'lint',
        '--',
        FILTER_ESLINT_TARGETS_FLAG,
        ...files.map(safePathArgument),
    ];
}

export function buildGuardedSpecsEnv(
    parentEnv: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
    if (platform === 'win32') {
        return parentEnv;
    }
    const existing = (parentEnv.PATH ?? '').split(delimiter).filter((entry) => entry.length > 0);
    const pathEntries = [...new Set([...existing, ...POSIX_SYSTEM_PATH_DIRS])];
    return { ...parentEnv, PATH: pathEntries.join(delimiter) };
}

export type GuardedSpawnResult = {
    error?: Error;
    status: number | null;
    stdout: string;
    stderr: string;
};

export type GuardedSpawnRunner = (
    command: string,
    args: readonly string[],
    options: { cwd: string; encoding: 'utf8'; shell: false; maxBuffer: number; env?: NodeJS.ProcessEnv }
) => GuardedSpawnResult;

type GuardedInstallResult = { status: 'passed' } | { status: 'install-failed'; detail: string };

function runGuardedInstall(
    guardScript: string,
    context: StaleBaseSpecRunContext,
    spawn: GuardedSpawnRunner
): GuardedInstallResult {
    const installResult = spawn(
        process.execPath,
        [guardScript, '--profile', 'focused', '--', 'pnpm', 'install', '--offline', '--frozen-lockfile'],
        { cwd: context.worktreeDir, encoding: 'utf8', shell: false, maxBuffer: MAX_BUFFER_BYTES }
    );
    if (installResult.error !== undefined) {
        return { status: 'install-failed', detail: installResult.error.message };
    }
    if (installResult.status !== 0) {
        return {
            status: 'install-failed',
            detail: summarizeOutput(
                installResult.stderr,
                installResult.stdout,
                `pnpm install exited ${installResult.status ?? 'signal'}`
            ),
        };
    }
    return { status: 'passed' };
}

function runGuardedVitest(
    guardScript: string,
    context: StaleBaseSpecRunContext,
    spawn: GuardedSpawnRunner
): StaleBaseSpecRunResult {
    const vitestResult = spawn(process.execPath, buildGuardedVitestArgs(guardScript, context.specs), {
        cwd: context.worktreeDir,
        encoding: 'utf8',
        shell: false,
        maxBuffer: MAX_BUFFER_BYTES,
        env: buildGuardedSpecsEnv(),
    });
    if (vitestResult.error !== undefined) {
        return { status: 'specs-failed', detail: vitestResult.error.message };
    }
    if (vitestResult.status !== 0) {
        return {
            status: 'specs-failed',
            detail: summarizeOutput(
                vitestResult.stderr,
                vitestResult.stdout,
                `vitest run exited ${vitestResult.status ?? 'signal'}`
            ),
        };
    }
    return { status: 'passed' };
}

export function runGuardedSpecs(
    context: StaleBaseSpecRunContext,
    spawn: GuardedSpawnRunner = spawnSync
): StaleBaseSpecRunResult {
    const guardScript = join(import.meta.dirname, 'resourceGuard.ts');
    const install = runGuardedInstall(guardScript, context, spawn);
    if (install.status !== 'passed') {
        return install;
    }
    return runGuardedVitest(guardScript, context, spawn);
}

export function runGuardedMergedTreeChecks(
    context: StaleBaseCheckRunContext,
    spawn: GuardedSpawnRunner = spawnSync
): StaleBaseSpecRunResult {
    const guardScript = join(import.meta.dirname, 'resourceGuard.ts');
    const install = runGuardedInstall(guardScript, context, spawn);
    if (install.status !== 'passed') {
        return install;
    }

    const env = buildGuardedSpecsEnv();
    for (const script of context.typecheckScripts) {
        const typecheckResult = spawn(process.execPath, buildGuardedTypecheckArgs(guardScript, script), {
            cwd: context.worktreeDir,
            encoding: 'utf8',
            shell: false,
            maxBuffer: MAX_BUFFER_BYTES,
            env,
        });
        if (typecheckResult.error !== undefined) {
            return { status: 'typecheck-failed', detail: `${script}: ${typecheckResult.error.message}` };
        }
        if (typecheckResult.status !== 0) {
            return {
                status: 'typecheck-failed',
                detail: summarizeOutput(
                    typecheckResult.stderr,
                    typecheckResult.stdout,
                    `pnpm ${script} exited ${typecheckResult.status ?? 'signal'}`
                ),
            };
        }
    }

    if (context.lintFiles.length > 0) {
        const lintResult = spawn(process.execPath, buildGuardedLintArgs(guardScript, context.lintFiles), {
            cwd: context.worktreeDir,
            encoding: 'utf8',
            shell: false,
            maxBuffer: MAX_BUFFER_BYTES,
            env,
        });
        if (lintResult.error !== undefined) {
            return { status: 'lint-failed', detail: lintResult.error.message };
        }
        if (lintResult.status !== 0) {
            return {
                status: 'lint-failed',
                detail: summarizeOutput(
                    lintResult.stderr,
                    lintResult.stdout,
                    `pnpm lint exited ${lintResult.status ?? 'signal'}`
                ),
            };
        }
    }

    if (context.specs.length === 0) {
        return { status: 'passed' };
    }
    return runGuardedVitest(guardScript, context, spawn);
}

type DirectoryIdentity = { dev: bigint; ino: bigint };

function directoryIdentity(path: string): DirectoryIdentity {
    const entry = lstatSync(path, { bigint: true });
    if (!entry.isDirectory()) {
        throw new Error(`stale-base scratch is not a real directory: ${path}`);
    }
    return { dev: entry.dev, ino: entry.ino };
}

function sameDirectory(path: string, identity: DirectoryIdentity): boolean {
    try {
        const current = directoryIdentity(path);
        return current.dev === identity.dev && current.ino === identity.ino;
    } catch {
        return false;
    }
}

type ScratchCustody = {
    primaryRoot: string;
    storage: string;
    storageIdentity: DirectoryIdentity;
    filesystem: StorageRootFilesystem | undefined;
    tempParent: string;
    parentIdentity: DirectoryIdentity;
    worktreeDir: string;
    registration?: { identity: DirectoryIdentity; head: string };
};

function matchingScratchWorktrees(custody: ScratchCustody) {
    const target = canonicalPath(custody.worktreeDir, realpathSync);
    return parseWorktrees(captureGit(custody.primaryRoot, ['worktree', 'list', '--porcelain', '-z'])).filter(
        (entry) => canonicalPath(entry.path, realpathSync) === target
    );
}

function cleanupTempWorktree(custody: ScratchCustody): void {
    const { primaryRoot, storage, storageIdentity, filesystem, tempParent, parentIdentity, worktreeDir } = custody;
    try {
        if (
            artifactStorageRootFor(primaryRoot, 'stale-base-checks', filesystem) !== storage ||
            !sameDirectory(storage, storageIdentity) ||
            !sameDirectory(tempParent, parentIdentity)
        ) {
            throw new Error('scratch identity is uncertain');
        }
        const matches = matchingScratchWorktrees(custody);
        if (custody.registration === undefined) {
            if (matches.length > 0) {
                throw new Error('scratch registration is uncertain');
            }
            rmdirSync(tempParent);
            return;
        }
        if (
            !sameDirectory(worktreeDir, custody.registration.identity) ||
            matches.length !== 1 ||
            !matches[0]?.detached ||
            matches[0].locked ||
            matches[0].head !== custody.registration.head
        ) {
            throw new Error('scratch worktree registration is uncertain');
        }
        const removeResult = spawnGit(primaryRoot, ['worktree', 'remove', '--force', worktreeDir]);
        if (removeResult.error !== undefined) {
            throw removeResult.error;
        }
        if (removeResult.status !== 0) {
            throw new Error(summarizeOutput(removeResult.stderr, removeResult.stdout, 'git worktree remove failed'));
        }
        if (matchingScratchWorktrees(custody).length > 0 || !sameDirectory(tempParent, parentIdentity)) {
            throw new Error('scratch removal could not be confirmed');
        }
        rmdirSync(tempParent);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`warning: retained stale-base scratch ${tempParent}: ${detail}\n`);
    }
}

function addScratchWorktree(custody: ScratchCustody, mainOid: string): void {
    const { primaryRoot, storage, storageIdentity, tempParent, parentIdentity, worktreeDir } = custody;
    if (
        artifactStorageRootFor(primaryRoot, 'stale-base-checks', custody.filesystem) !== storage ||
        !sameDirectory(storage, storageIdentity) ||
        !sameDirectory(tempParent, parentIdentity) ||
        parentIdentity.dev !== statSync(primaryRoot, { bigint: true }).dev
    ) {
        throw new Error(`stale-base scratch custody changed: ${tempParent}`);
    }
    captureGit(primaryRoot, ['worktree', 'add', '--detach', worktreeDir, mainOid]);
    const worktreeIdentity = directoryIdentity(worktreeDir);
    const matches = matchingScratchWorktrees(custody);
    if (
        worktreeIdentity.dev !== parentIdentity.dev ||
        matches.length !== 1 ||
        !matches[0]?.detached ||
        matches[0].locked ||
        matches[0].head !== mainOid
    ) {
        throw new Error(`stale-base scratch registration is uncertain: ${worktreeDir}`);
    }
    custody.registration = { identity: worktreeIdentity, head: mainOid };
}

function allocateScratchWorktree(primaryRoot: string, filesystem: StorageRootFilesystem | undefined): ScratchCustody {
    const storage = artifactStorageRootFor(primaryRoot, 'stale-base-checks', filesystem);
    mkdirSync(storage, { recursive: true, mode: 0o700 });
    if (artifactStorageRootFor(primaryRoot, 'stale-base-checks', filesystem) !== storage) {
        throw new Error(`stale-base scratch storage changed: ${storage}`);
    }
    const storageIdentity = directoryIdentity(storage);
    const tempParent = mkdtempSync(join(storage, TEMP_DIR_PREFIX));
    const parentIdentity = directoryIdentity(tempParent);
    const worktreeDir = join(tempParent, 'worktree');
    return {
        primaryRoot,
        storage,
        storageIdentity,
        filesystem,
        tempParent,
        parentIdentity,
        worktreeDir,
    };
}

export function verifyStaleBaseSpecsInWorktree(options: VerifyStaleBaseSpecsOptions): StaleBaseSpecVerification {
    const { primaryRoot, mainRef, headRefOid } = options;
    const gitCapture = options.gitCapture ?? ((args) => captureGit(primaryRoot, args));
    const plan = planStaleBaseSpecCheck(gitCapture, mainRef, headRefOid);
    if (plan.status === 'current-base') {
        return {
            status: 'skipped-current-base',
            mainOid: plan.mainOid,
            mergeBase: plan.mergeBase,
            specs: [],
            lintFiles: [],
            typecheckScripts: [],
        };
    }

    const pairKey = `${plan.mainOid}:${headRefOid}`;
    if (options.alreadyVerified?.has(pairKey)) {
        return {
            status: 'skipped-already-verified',
            mainOid: plan.mainOid,
            mergeBase: plan.mergeBase,
            specs: plan.specs,
            lintFiles: plan.lintFiles,
            typecheckScripts: plan.typecheckScripts,
        };
    }

    const custody = allocateScratchWorktree(primaryRoot, options.storageFilesystem);
    const { worktreeDir } = custody;
    try {
        addScratchWorktree(custody, plan.mainOid);
        const mergeResult = spawnGit(worktreeDir, [
            '-c',
            'user.name=sourdaw-delivery-check',
            '-c',
            'user.email=delivery-check@sourdaw.invalid',
            'merge',
            '--no-commit',
            '--no-ff',
            headRefOid,
        ]);
        if (mergeResult.error !== undefined) {
            throw mergeResult.error;
        }
        if (mergeResult.status !== 0) {
            return {
                status: 'merge-conflict',
                mainOid: plan.mainOid,
                mergeBase: plan.mergeBase,
                specs: plan.specs,
                lintFiles: plan.lintFiles,
                typecheckScripts: plan.typecheckScripts,
                detail: summarizeOutput(
                    mergeResult.stderr,
                    mergeResult.stdout,
                    `git merge exited ${mergeResult.status ?? 'signal'}`
                ),
            };
        }

        const runner = options.runChecks ?? runGuardedMergedTreeChecks;
        const runResult = runner({
            worktreeDir,
            primaryRoot,
            specs: plan.specs,
            lintFiles: plan.lintFiles,
            typecheckScripts: plan.typecheckScripts,
        });
        if (runResult.status === 'passed') {
            return {
                status: 'passed',
                mainOid: plan.mainOid,
                mergeBase: plan.mergeBase,
                specs: plan.specs,
                lintFiles: plan.lintFiles,
                typecheckScripts: plan.typecheckScripts,
            };
        }
        return {
            status: runResult.status,
            mainOid: plan.mainOid,
            mergeBase: plan.mergeBase,
            specs: plan.specs,
            lintFiles: plan.lintFiles,
            typecheckScripts: plan.typecheckScripts,
            detail: runResult.detail,
        };
    } finally {
        cleanupTempWorktree(custody);
    }
}

function formatSpecList(specs: readonly string[]): string {
    if (specs.length <= REFUSAL_SPEC_LIMIT) {
        return specs.join(', ');
    }
    const visible = specs.slice(0, REFUSAL_SPEC_LIMIT).join(', ');
    return `${visible} (+${specs.length - REFUSAL_SPEC_LIMIT} more)`;
}

const FAILURE_REASON_LABELS: Record<
    'merge-conflict' | 'install-failed' | 'specs-failed' | 'typecheck-failed' | 'lint-failed',
    string
> = {
    'merge-conflict': 'conflicted while merging onto current origin/main',
    'install-failed': 'failed offline dependency install on merged origin/main',
    'specs-failed': 'failed Vitest spec verification on merged origin/main',
    'typecheck-failed': 'failed TypeScript verification on merged origin/main',
    'lint-failed': 'failed changed-file lint verification on merged origin/main',
};

export function validateStaleBaseSpecs(
    pullRequest: { number: number; headRefOid: string },
    port: StaleBaseSpecPort,
    verifiedPairs?: Set<string>
): void {
    const result = port.verifyStaleBaseSpecs(pullRequest.headRefOid, verifiedPairs);
    switch (result.status) {
        case 'skipped-current-base':
        case 'skipped-already-verified':
            return;
        case 'passed':
            verifiedPairs?.add(`${result.mainOid}:${pullRequest.headRefOid}`);
            port.log(
                `stale-base spec guard passed (${result.specs.length} spec(s), ${result.lintFiles.length} lint file(s), ` +
                    `${result.typecheckScripts.length} typecheck(s) against origin/main ${result.mainOid.slice(0, 10)})`
            );
            return;
        case 'merge-conflict':
        case 'install-failed':
        case 'specs-failed':
        case 'typecheck-failed':
        case 'lint-failed':
            fail(
                `PR #${pullRequest.number} stale-base spec guard ${FAILURE_REASON_LABELS[result.status]} ` +
                    `(origin/main ${result.mainOid}, merge-base ${result.mergeBase}, ` +
                    `specs: ${formatSpecList(result.specs)}). ` +
                    `Detail: ${result.detail}\n` +
                    'Merge current origin/main into the lane, repair the failing check(s), and publish a fresh head.'
            );
    }
}
