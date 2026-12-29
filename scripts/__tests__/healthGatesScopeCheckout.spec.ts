import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';

type UnknownRecord = Record<string, unknown>;

type RepoFixture = {
    root: string;
    remote: string;
    work: string;
    base: string;
    firstParent: string;
    head: string;
    checkout: string;
};

type ShimFailMode = 'none' | 'first' | 'all' | 'unshallow-then-fail-first';

type CommandShim = {
    env: Record<string, string>;
    readFetchCalls: () => string[];
    readSleepCalls: () => string[];
};

type ScopePlanResult = {
    status: number | null;
    stdout: string;
    stderr: string;
    output: string;
    manifest: UnknownRecord;
};

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const PLAN_SCRIPT = join(REPO_ROOT, 'scripts/prValidationScope.ts');
const WORKFLOW_PATH = join(REPO_ROOT, '.github/workflows/health-gates.yml');
const OFFLINE_ORIGIN_URL = 'file:///nonexistent-sourdaw-scope-checkout/remote.git';

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

function trackTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function asRecord(value: unknown, label: string): UnknownRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return value as UnknownRecord;
}

function readFetchHistoryStepScript(): string {
    const document = parseDocument(readFileSync(WORKFLOW_PATH, 'utf8'));
    if (document.errors.length > 0) {
        throw new Error(`health-gates.yml invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`);
    }
    const parsed = asRecord(document.toJS(), 'health-gates.yml');
    const jobs = asRecord(parsed.jobs, 'jobs');
    const scope = asRecord(jobs.scope, 'scope');
    const steps = scope.steps;
    if (!Array.isArray(steps)) {
        throw new TypeError('scope steps must be an array');
    }
    const step = steps.find((candidate: unknown) => asRecord(candidate, 'step').name === 'Fetch planning history');
    if (step === undefined) {
        throw new Error('missing Fetch planning history step in health-gates.yml');
    }
    const run = asRecord(step, 'Fetch planning history').run;
    if (typeof run !== 'string') {
        throw new TypeError('Fetch planning history run must be a string');
    }
    return run;
}

const FETCH_HISTORY_SCRIPT = readFetchHistoryStepScript();

function git(directory: string, args: readonly string[], extraEnv?: Readonly<Record<string, string>>): string {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', directory, ...args], {
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            ...extraEnv,
        },
    });
    if (result.error || result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.error?.message ?? result.stderr}`);
    }
    return result.stdout.trim();
}

function writeRepoFile(repo: string, relativePath: string, content: string): void {
    const fullPath = join(repo, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
}

function createBasePackageJson(scripts: Record<string, string>): string {
    return `${JSON.stringify({ name: 'fixture', private: true, scripts }, null, 4)}\n`;
}

function seedFastImportCommits(work: string, count: number): void {
    const lines: string[] = [];
    const baseHelper = 'export function value(): number {\n    return 1;\n}\n';
    const basePkg = createBasePackageJson({ existing: 'echo ok' });
    const baseOld = 'export const moved = 1;\n';

    lines.push(
        'commit refs/heads/main',
        'mark :1',
        'committer Fixture <fixture@example.invalid> 1700000001 +0000',
        `data ${Buffer.byteLength('base')}`,
        'base',
        'M 100644 inline src/helpers/helper.ts',
        `data ${Buffer.byteLength(baseHelper)}`,
        baseHelper,
        'M 100644 inline src/oldName.ts',
        `data ${Buffer.byteLength(baseOld)}`,
        baseOld,
        'M 100644 inline package.json',
        `data ${Buffer.byteLength(basePkg)}`,
        basePkg
    );

    for (let index = 2; index <= count + 1; index += 1) {
        const msg = `main-${String(index).padStart(4, '0')}`;
        const body = `export const mainStep = ${index};\n`;
        lines.push(
            'commit refs/heads/main',
            `mark :${index}`,
            `committer Fixture <fixture@example.invalid> ${1700000000 + index} +0000`,
            `data ${Buffer.byteLength(msg)}`,
            msg,
            `from :${index - 1}`,
            'M 100644 inline src/concurrentMain.ts',
            `data ${Buffer.byteLength(body)}`,
            body
        );
    }

    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', work, 'fast-import', '--quiet'], {
        input: `${lines.join('\n')}\n`,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    if (result.error || result.status !== 0) {
        throw new Error(`fast-import failed: ${result.error?.message ?? result.stderr}`);
    }
    git(work, ['reset', '--hard', 'refs/heads/main', '--quiet']);
}

function createFixture(options: {
    mainAdvanceCount: number;
    prChanges: Record<string, string>;
    prRenames?: ReadonlyArray<readonly [string, string]>;
    mergeMode?: 'merge' | 'direct';
}): RepoFixture {
    const root = trackTempDir('sourdaw-scope-history-');
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    mkdirSync(remote, { recursive: true });
    mkdirSync(work, { recursive: true });

    git(remote, ['init', '--bare', '--initial-branch=main']);
    git(remote, ['config', 'uploadpack.allowfilter', 'true']);
    git(remote, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);

    git(work, ['init', '--initial-branch=main']);
    git(work, ['config', 'user.name', 'Fixture']);
    git(work, ['config', 'user.email', 'fixture@example.invalid']);
    git(work, ['remote', 'add', 'origin', pathToFileURL(remote).href]);

    seedFastImportCommits(work, options.mainAdvanceCount);
    const base = git(work, ['rev-list', '--reverse', 'refs/heads/main']).split('\n')[0] ?? '';
    const firstParent = git(work, ['rev-parse', 'refs/heads/main']);

    // Add unrelated branch and tag to verify the fetch never pulls them.
    git(work, ['checkout', '-b', 'unrelated-branch', base, '--quiet']);
    writeRepoFile(work, 'src/unrelated.ts', 'export const unrelated = true;\n');
    git(work, ['add', 'src/unrelated.ts']);
    git(work, ['commit', '-m', 'unrelated branch commit', '--quiet']);
    git(work, ['tag', 'v0.0.1-fixture']);

    git(work, ['checkout', '-b', 'pr-branch', base, '--quiet']);
    for (const [path, content] of Object.entries(options.prChanges)) {
        writeRepoFile(work, path, content);
        git(work, ['add', path]);
    }
    for (const [from, to] of options.prRenames ?? []) {
        git(work, ['mv', from, to]);
    }
    git(work, ['commit', '-m', 'pr change', '--quiet']);
    const head = git(work, ['rev-parse', 'HEAD']);

    let checkout = head;
    if ((options.mergeMode ?? 'merge') === 'merge') {
        git(work, ['checkout', '--detach', firstParent, '--quiet']);
        git(work, ['merge', '--no-ff', '-m', 'Merge PR', 'pr-branch', '--quiet']);
        checkout = git(work, ['rev-parse', 'HEAD']);
        git(work, ['push', 'origin', 'refs/heads/main:refs/heads/main', 'HEAD:refs/pull/1/merge', '--quiet']);
    } else {
        git(work, [
            'push',
            'origin',
            'refs/heads/main:refs/heads/main',
            'refs/heads/pr-branch:refs/heads/pr-branch',
            '--quiet',
        ]);
    }
    git(work, ['push', 'origin', 'refs/heads/unrelated-branch:refs/heads/unrelated-branch', '--tags', '--quiet']);

    return { root, remote, work, base, firstParent, head, checkout };
}

function createCommandShim(failMode: ShimFailMode): CommandShim {
    const resolved = spawnSync('which', ['git'], { encoding: 'utf8', env: process.env });
    const realGit = resolved.stdout.trim();
    if (resolved.error || resolved.status !== 0 || realGit === '') {
        throw new Error(`unable to locate git binary: ${resolved.error?.message ?? resolved.stderr}`);
    }
    const dir = trackTempDir('sourdaw-scope-shim-');
    const fetchLog = join(dir, 'fetch.log');
    const sleepLog = join(dir, 'sleep.log');
    const gitShim = join(dir, 'git');
    const sleepShim = join(dir, 'sleep');

    writeFileSync(
        gitShim,
        [
            '#!/bin/sh',
            'set -eu',
            'is_fetch=false',
            'skip_next=false',
            'for arg in "$@"; do',
            '  if [ "$skip_next" = true ]; then',
            '    skip_next=false',
            '    continue',
            '  fi',
            '  case "$arg" in',
            '    -c|-C|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env|--attr-source)',
            '      skip_next=true',
            '      ;;',
            '    -*)',
            '      ;;',
            '    fetch)',
            '      is_fetch=true',
            '      break',
            '      ;;',
            '    *)',
            '      break',
            '      ;;',
            '  esac',
            'done',
            'if [ "$is_fetch" = true ]; then',
            '  printf "%s\\n" "$*" >> "$FETCH_LOG"',
            '  count=$(wc -l < "$FETCH_LOG" | tr -d " ")',
            '  if [ "${SHIM_FAIL_FETCH:-none}" = "all" ]; then',
            '    printf "fatal: simulated persistent fetch failure\\n" >&2',
            '    exit 128',
            '  fi',
            '  if [ "${SHIM_FAIL_FETCH:-none}" = "first" ] && [ "$count" -eq 1 ]; then',
            '    printf "fatal: simulated transient fetch failure\\n" >&2',
            '    exit 128',
            '  fi',
            '  if [ "${SHIM_FAIL_FETCH:-none}" = "unshallow-then-fail-first" ]; then',
            '    case "$*" in',
            '      *--unshallow*)',
            '        if [ ! -f "$FETCH_LOG.unshallow_failed" ]; then',
            '          : > "$FETCH_LOG.unshallow_failed"',
            '          "$REAL_GIT" "$@" || exit $?',
            '          printf "fatal: simulated failure after unshallow\\n" >&2',
            '          exit 128',
            '        fi',
            '        ;;',
            '    esac',
            '  fi',
            'fi',
            'exec "$REAL_GIT" "$@"',
            '',
        ].join('\n'),
        'utf8'
    );
    chmodSync(gitShim, 0o755);

    writeFileSync(sleepShim, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\nexit 0\n', 'utf8');
    chmodSync(sleepShim, 0o755);

    return {
        env: {
            PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
            FETCH_LOG: fetchLog,
            SLEEP_LOG: sleepLog,
            REAL_GIT: realGit,
            SHIM_FAIL_FETCH: failMode,
        },
        readFetchCalls: () => readLogLines(fetchLog),
        readSleepCalls: () => readLogLines(sleepLog),
    };
}

function readLogLines(path: string): string[] {
    if (!existsSync(path)) {
        return [];
    }
    const content = readFileSync(path, 'utf8').trim();
    return content === '' ? [] : content.split('\n');
}

function createDepthClone(fixture: RepoFixture, depth: number, refSpec?: string): string {
    const clone = mkdtempSync(join(fixture.root, 'clone-'));
    git(clone, ['init', '--initial-branch=main']);
    git(clone, ['remote', 'add', 'origin', pathToFileURL(fixture.remote).href]);
    const targetRef = refSpec ?? `+${fixture.checkout}:refs/remotes/pull/1/merge`;
    git(clone, ['fetch', '--no-tags', `--depth=${depth}`, 'origin', targetRef]);
    git(clone, ['checkout', '--detach', fixture.checkout, '--quiet']);
    return clone;
}

function runFetchHistoryStep(clone: string, envOverrides: Readonly<Record<string, string>>): SpawnSyncReturns<string> {
    return spawnSync('bash', ['-c', FETCH_HISTORY_SCRIPT], {
        cwd: clone,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            ...envOverrides,
        },
    });
}

function runPlanOffline(clone: string, base: string, head: string): ScopePlanResult {
    git(clone, ['remote', 'set-url', 'origin', OFFLINE_ORIGIN_URL]);
    const githubOutput = join(clone, '.github-output.tmp');
    writeFileSync(githubOutput, '', 'utf8');
    const result = spawnSync('node', [PLAN_SCRIPT, 'plan'], {
        cwd: clone,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_NO_LAZY_FETCH: '1',
            BASE_SHA: base,
            HEAD_SHA: head,
            GITHUB_OUTPUT: githubOutput,
        },
    });
    const manifestPath = join(clone, 'pr-validation-scope.json');
    let manifest: UnknownRecord = {};
    if (result.status === 0 && existsSync(manifestPath)) {
        manifest = asRecord(JSON.parse(readFileSync(manifestPath, 'utf8')), 'manifest');
    }
    const output = readFileSync(githubOutput, 'utf8');
    rmSync(githubOutput, { force: true });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output, manifest };
}

describe('health-gates Fetch planning history step', () => {
    it('skips extra fetches when firstParent equals BASE_SHA and plans offline', () => {
        const fixture = createFixture({
            mainAdvanceCount: 0,
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const shim = createCommandShim('all');
        const clone = createDepthClone(fixture, 2);

        const result = runFetchHistoryStep(clone, {
            ...shim.env,
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(shim.readFetchCalls()).toEqual([]);

        const plan = runPlanOffline(clone, fixture.base, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('broad');
        expect(plan.manifest.reasons).toEqual([
            {
                path: 'src/helpers/helper.ts',
                reason: 'product, shared, deleted, renamed, or unclassified path; broad validation',
            },
        ]);
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, ['diff', '--name-status', '-z', '--find-renames', fixture.firstParent, fixture.checkout]),
            changes: [{ path: 'src/helpers/helper.ts', status: 'M' }],
            files: ['src/helpers/helper.ts'],
            skipped: [],
        });
    });

    it('fails to see firstParent when bootstrapped with fetch-depth: 1', () => {
        const fixture = createFixture({
            mainAdvanceCount: 0,
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const clone = createDepthClone(fixture, 1);
        const result = runFetchHistoryStep(clone, {
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });

        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain('two-parent merge');
    });

    it('deepens cleanly via --deepen=64 when main advances 5 commits and plans isolated edits offline', () => {
        const fixture = createFixture({
            mainAdvanceCount: 5,
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const shim = createCommandShim('none');
        const clone = createDepthClone(fixture, 2);

        const result = runFetchHistoryStep(clone, {
            ...shim.env,
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(shim.readFetchCalls()).toEqual([
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=64 origin ${fixture.firstParent}`,
        ]);
        expect(git(clone, ['for-each-ref', '--format=%(refname)'])).toBe('refs/remotes/pull/1/merge');

        const plan = runPlanOffline(clone, fixture.base, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('broad');
        expect(plan.manifest.reasons).toEqual([
            {
                path: 'src/helpers/helper.ts',
                reason: 'product, shared, deleted, renamed, or unclassified path; broad validation',
            },
        ]);
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, ['diff', '--name-status', '-z', '--find-renames', fixture.firstParent, fixture.checkout]),
            changes: [{ path: 'src/helpers/helper.ts', status: 'M' }],
            files: ['src/helpers/helper.ts'],
            skipped: [],
        });
    });

    it('resolves renames and excludes concurrent main changes offline after deepen', () => {
        const fixture = createFixture({
            mainAdvanceCount: 5,
            prChanges: {},
            prRenames: [['src/oldName.ts', 'src/newName.ts']],
        });
        const clone = createDepthClone(fixture, 2);

        const result = runFetchHistoryStep(clone, {
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });
        expect(result.status, result.stderr).toBe(0);

        const plan = runPlanOffline(clone, fixture.base, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('broad');
        expect(Array.isArray(plan.manifest.reasons)).toBe(true);
        const reasonPaths: string[] = [];
        for (const entry of plan.manifest.reasons as unknown[]) {
            const record = asRecord(entry, 'reason');
            expect(typeof record.path).toBe('string');
            if (typeof record.path === 'string') {
                reasonPaths.push(record.path);
            }
        }
        expect(reasonPaths).toEqual(['src/newName.ts', 'src/oldName.ts']);
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, ['diff', '--name-status', '-z', '--find-renames', fixture.firstParent, fixture.checkout]),
            changes: [
                { path: 'src/newName.ts', status: 'R100' },
                { path: 'src/oldName.ts', status: 'R100' },
            ],
            files: ['src/newName.ts'],
            skipped: [{ path: 'src/oldName.ts', reason: 'deleted' }],
        });
    });

    it('resolves operational package.json script routes offline after deepen', () => {
        const fixture = createFixture({
            mainAdvanceCount: 5,
            prChanges: {
                'package.json': createBasePackageJson({
                    existing: 'echo ok',
                    'retarget:plan': 'node scripts/retargetCapabilitySnapshot.ts',
                }),
            },
        });
        const clone = createDepthClone(fixture, 2);

        const result = runFetchHistoryStep(clone, {
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });
        expect(result.status, result.stderr).toBe(0);

        const plan = runPlanOffline(clone, fixture.base, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('tooling');
        expect(plan.manifest.reasons).toEqual([
            {
                path: 'package.json',
                reason: 'known operational script route; security/static checks without end-to-end execution',
            },
        ]);
    });

    it('escalates past deepen=64 and deepen=256 to --filter=blob:none --unshallow when main advances >320 commits', () => {
        const fixture = createFixture({
            mainAdvanceCount: 330,
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const shim = createCommandShim('none');
        const clone = createDepthClone(fixture, 2);

        const result = runFetchHistoryStep(clone, {
            ...shim.env,
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(shim.readFetchCalls()).toEqual([
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=64 origin ${fixture.firstParent}`,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=256 origin ${fixture.firstParent}`,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --unshallow --filter=blob:none origin ${fixture.firstParent} ${fixture.base}`,
        ]);
        expect(git(clone, ['rev-parse', '--is-shallow-repository'])).toBe('false');
        expect(git(clone, ['merge-base', fixture.base, fixture.firstParent])).toBe(fixture.base);
        expect(git(clone, ['for-each-ref', '--format=%(refname)'])).toBe('refs/remotes/pull/1/merge');

        const plan = runPlanOffline(clone, fixture.base, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('broad');
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, ['diff', '--name-status', '-z', '--find-renames', fixture.firstParent, fixture.checkout]),
            changes: [{ path: 'src/helpers/helper.ts', status: 'M' }],
            files: ['src/helpers/helper.ts'],
            skipped: [],
        });
    });

    it('handles rename and package.json edits offline after filtered unshallow (>320 commits)', () => {
        const fixture = createFixture({
            mainAdvanceCount: 330,
            prChanges: {
                'package.json': createBasePackageJson({
                    existing: 'echo ok',
                    'retarget:plan': 'node scripts/retargetCapabilitySnapshot.ts',
                }),
            },
            prRenames: [['src/oldName.ts', 'src/newName.ts']],
        });
        const shim = createCommandShim('none');
        const clone = createDepthClone(fixture, 2);

        const result = runFetchHistoryStep(clone, {
            ...shim.env,
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(git(clone, ['rev-parse', '--is-shallow-repository'])).toBe('false');

        const plan = runPlanOffline(clone, fixture.base, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('broad');
        expect(Array.isArray(plan.manifest.reasons)).toBe(true);
        const reasonPaths: string[] = [];
        for (const entry of plan.manifest.reasons as unknown[]) {
            const record = asRecord(entry, 'reason');
            expect(typeof record.path).toBe('string');
            if (typeof record.path === 'string') {
                reasonPaths.push(record.path);
            }
        }
        expect(reasonPaths).toEqual(['package.json', 'src/newName.ts', 'src/oldName.ts']);
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, ['diff', '--name-status', '-z', '--find-renames', fixture.firstParent, fixture.checkout]),
            changes: [
                { path: 'package.json', status: 'M' },
                { path: 'src/newName.ts', status: 'R100' },
                { path: 'src/oldName.ts', status: 'R100' },
            ],
            files: ['src/newName.ts'],
            skipped: [
                { path: 'package.json', reason: 'not-a-lint-target' },
                { path: 'src/oldName.ts', reason: 'deleted' },
            ],
        });
    });

    it('recomputes shallow state on retry after Branch A filtered unshallow clears .git/shallow and fails', () => {
        const fixture = createFixture({
            mainAdvanceCount: 330,
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const shim = createCommandShim('unshallow-then-fail-first');
        const clone = createDepthClone(fixture, 2);

        const result = runFetchHistoryStep(clone, {
            ...shim.env,
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(shim.readFetchCalls()).toEqual([
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=64 origin ${fixture.firstParent}`,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=256 origin ${fixture.firstParent}`,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --unshallow --filter=blob:none origin ${fixture.firstParent} ${fixture.base}`,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --filter=blob:none origin ${fixture.firstParent} ${fixture.base}`,
        ]);
        expect(shim.readSleepCalls()).toEqual(['5']);
        expect(git(clone, ['rev-parse', '--is-shallow-repository'])).toBe('false');
        const plan = runPlanOffline(clone, fixture.base, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, ['diff', '--name-status', '-z', '--find-renames', fixture.firstParent, fixture.checkout]),
            changes: [{ path: 'src/helpers/helper.ts', status: 'M' }],
            files: ['src/helpers/helper.ts'],
            skipped: [],
        });
    });

    it('handles non-merge checkout (checkout === HEAD_SHA) when main advances >320 commits and on partial-unshallow retry', () => {
        const fixture = createFixture({
            mainAdvanceCount: 330,
            mergeMode: 'direct',
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const expectedCalls = [
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=64 origin ${fixture.firstParent} ${fixture.head}`,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=256 origin ${fixture.firstParent} ${fixture.head}`,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --unshallow origin ${fixture.firstParent} ${fixture.head}`,
        ];
        const shim = createCommandShim('none');
        const clone = createDepthClone(fixture, 2, `+${fixture.head}:refs/remotes/origin/pr-branch`);

        const result = runFetchHistoryStep(clone, {
            ...shim.env,
            BASE_SHA: fixture.firstParent,
            HEAD_SHA: fixture.head,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(shim.readFetchCalls()).toEqual(expectedCalls);
        expect(git(clone, ['rev-parse', '--is-shallow-repository'])).toBe('false');
        expect(git(clone, ['merge-base', fixture.firstParent, fixture.head])).toBe(fixture.base);
        const plan = runPlanOffline(clone, fixture.firstParent, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('broad');
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, [
                'diff',
                '--name-status',
                '-z',
                '--find-renames',
                `${fixture.firstParent}...${fixture.head}`,
            ]),
            changes: [{ path: 'src/helpers/helper.ts', status: 'M' }],
            files: ['src/helpers/helper.ts'],
            skipped: [],
        });

        const retryShim = createCommandShim('unshallow-then-fail-first');
        const retryClone = createDepthClone(fixture, 2, `+${fixture.head}:refs/remotes/origin/pr-branch`);
        const retryResult = runFetchHistoryStep(retryClone, {
            ...retryShim.env,
            BASE_SHA: fixture.firstParent,
            HEAD_SHA: fixture.head,
        });
        expect(retryResult.status, retryResult.stderr).toBe(0);
        expect(retryShim.readFetchCalls()).toEqual([
            ...expectedCalls,
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules origin ${fixture.firstParent} ${fixture.head}`,
        ]);
        expect(retryShim.readSleepCalls()).toEqual(['5']);
    });

    it('handles non-merge checkout (checkout === HEAD_SHA) when main advances 5 commits', () => {
        const fixture = createFixture({
            mainAdvanceCount: 5,
            mergeMode: 'direct',
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const shim = createCommandShim('none');
        const clone = createDepthClone(fixture, 2, `+${fixture.head}:refs/remotes/origin/pr-branch`);

        const result = runFetchHistoryStep(clone, {
            ...shim.env,
            BASE_SHA: fixture.firstParent,
            HEAD_SHA: fixture.head,
        });

        expect(result.status, result.stderr).toBe(0);
        expect(shim.readFetchCalls()).toEqual([
            `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=64 origin ${fixture.firstParent} ${fixture.head}`,
        ]);
        expect(git(clone, ['merge-base', fixture.firstParent, fixture.head])).toBe(fixture.base);
        expect(git(clone, ['for-each-ref', '--format=%(refname)'])).toBe('refs/remotes/origin/pr-branch');

        const plan = runPlanOffline(clone, fixture.firstParent, fixture.head);
        expect(plan.status, plan.stderr).toBe(0);
        expect(plan.manifest.profile).toBe('broad');
        expect(plan.manifest.reasons).toEqual([
            {
                path: 'src/helpers/helper.ts',
                reason: 'product, shared, deleted, renamed, or unclassified path; broad validation',
            },
        ]);
        expect(plan.manifest.lint).toEqual({
            mode: 'files',
            checkout: fixture.checkout,
            diff: git(clone, [
                'diff',
                '--name-status',
                '-z',
                '--find-renames',
                `${fixture.firstParent}...${fixture.head}`,
            ]),
            changes: [{ path: 'src/helpers/helper.ts', status: 'M' }],
            files: ['src/helpers/helper.ts'],
            skipped: [],
        });
    });

    it('retries once on transient fetch failure and fails closed after two failures', () => {
        const fixture = createFixture({
            mainAdvanceCount: 5,
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const expectedFetch = `-c protocol.version=2 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --deepen=64 origin ${fixture.firstParent}`;

        const retryShim = createCommandShim('first');
        const retryClone = createDepthClone(fixture, 2);
        const retryResult = runFetchHistoryStep(retryClone, {
            ...retryShim.env,
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });
        expect(retryResult.status, retryResult.stderr).toBe(0);
        expect(retryShim.readFetchCalls()).toEqual([expectedFetch, expectedFetch]);
        expect(retryShim.readSleepCalls()).toEqual(['5']);

        const failShim = createCommandShim('all');
        const failClone = createDepthClone(fixture, 2);
        const failResult = runFetchHistoryStep(failClone, {
            ...failShim.env,
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.head,
        });
        expect(failResult.status).not.toBe(0);
        expect(failShim.readFetchCalls()).toEqual([expectedFetch, expectedFetch]);
        expect(failShim.readSleepCalls()).toEqual(['5']);
    });

    it('fails closed for invalid SHAs, non-merge integration commits, and non-ancestor BASE_SHA', () => {
        const fixture = createFixture({
            mainAdvanceCount: 0,
            prChanges: { 'src/helpers/helper.ts': 'export function value(): number {\n    return 2;\n}\n' },
        });
        const clone = createDepthClone(fixture, 2);

        const invalidBase = runFetchHistoryStep(clone, {
            BASE_SHA: 'not-a-sha',
            HEAD_SHA: fixture.head,
        });
        expect(invalidBase.status).not.toBe(0);
        expect(invalidBase.stdout).toContain('40-character hex commit SHAs');

        const invalidHead = runFetchHistoryStep(clone, {
            BASE_SHA: fixture.base,
            HEAD_SHA: 'deadbeef',
        });
        expect(invalidHead.status).not.toBe(0);

        const nonMerge = runFetchHistoryStep(clone, {
            BASE_SHA: fixture.base,
            HEAD_SHA: fixture.firstParent,
        });
        expect(nonMerge.status).not.toBe(0);
        expect(nonMerge.stdout).toContain('two-parent merge');

        // Unrelated commit branches from base and is not an ancestor of firstParent.
        const unrelatedBranchCommit = git(fixture.work, ['rev-parse', 'unrelated-branch']);
        const nonAncestor = runFetchHistoryStep(clone, {
            BASE_SHA: unrelatedBranchCommit,
            HEAD_SHA: fixture.head,
        });
        expect(nonAncestor.status).not.toBe(0);
        expect(nonAncestor.stdout).toContain('first parent does not descend from BASE_SHA');
    });
});
