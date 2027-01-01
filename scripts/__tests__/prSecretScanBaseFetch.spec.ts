import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';

type UnknownRecord = Record<string, unknown>;

type FetchScripts = {
    first: string;
    retry: string;
};

type FetchFixture = {
    root: string;
    remote: string;
    base: string;
    head: string;
};

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const WORKFLOW_PATH = join(REPO_ROOT, '.github/workflows/validation.yml');
const FIRST_FETCH_STEP = 'Fetch immutable base SHA';
const RETRY_FETCH_STEP = 'Retry stalled immutable base fetch';
const TEMP_PREFIX = 'sourdaw-pr-secret-fetch-';
const CASE_TIMEOUT_MS = 30_000;

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

function asRecord(value: unknown, label: string): UnknownRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return value as UnknownRecord;
}

function readFetchScripts(): FetchScripts {
    const document = parseDocument(readFileSync(WORKFLOW_PATH, 'utf8'));
    if (document.errors.length > 0) {
        throw new Error(`validation.yml invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`);
    }
    const workflow = asRecord(document.toJS(), 'validation.yml');
    const jobs = asRecord(workflow.jobs, 'jobs');
    const prSecrets = asRecord(jobs['pr-secrets'], 'pr-secrets');
    const rawSteps = prSecrets.steps;
    if (!Array.isArray(rawSteps)) {
        throw new TypeError('pr-secrets steps must be an array');
    }
    const steps = rawSteps.map((candidate) => asRecord(candidate, 'step'));
    const readRun = (name: string): string => {
        const step = steps.find((candidate) => candidate.name === name);
        if (step === undefined) {
            throw new Error(`missing ${name} step in validation.yml`);
        }
        if (typeof step.run !== 'string' || step.run.trim() === '') {
            throw new TypeError(`${name} run must be a non-empty string`);
        }
        return step.run;
    };
    return { first: readRun(FIRST_FETCH_STEP), retry: readRun(RETRY_FETCH_STEP) };
}

const FETCH_SCRIPTS = readFetchScripts();

function gitEnvironment(): NodeJS.ProcessEnv {
    return {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
    };
}

function git(directory: string, args: readonly string[]): string {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', directory, ...args], {
        encoding: 'utf8',
        env: gitEnvironment(),
    });
    if (result.error || result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.error?.message ?? result.stderr}`);
    }
    return result.stdout.trim();
}

function hasCommit(directory: string, sha: string): boolean {
    const result = spawnSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', '-C', directory, 'cat-file', '-e', `${sha}^{commit}`],
        {
            encoding: 'utf8',
            env: gitEnvironment(),
        }
    );
    if (result.error) {
        throw new Error(`git cat-file -e ${sha} failed: ${result.error.message}`);
    }
    return result.status === 0;
}

function createFetchFixture(): FetchFixture {
    const root = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
    tempDirs.push(root);
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    mkdirSync(remote);
    mkdirSync(work);

    git(remote, ['init', '--bare', '--initial-branch=main']);
    git(remote, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
    git(remote, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    git(work, ['init', '--initial-branch=main']);
    git(work, ['config', 'user.name', 'Fixture']);
    git(work, ['config', 'user.email', 'fixture@example.invalid']);

    writeFileSync(join(work, 'base.txt'), 'base\n', 'utf8');
    git(work, ['add', 'base.txt']);
    git(work, ['commit', '-m', 'base', '--quiet']);
    const base = git(work, ['rev-parse', 'HEAD']);

    git(work, ['remote', 'add', 'origin', pathToFileURL(remote).href]);
    git(work, ['push', 'origin', 'main', '--quiet']);

    git(work, ['checkout', '-b', 'pr-branch', '--quiet']);
    writeFileSync(join(work, 'head.txt'), 'head\n', 'utf8');
    git(work, ['add', 'head.txt']);
    git(work, ['commit', '-m', 'head', '--quiet']);
    const head = git(work, ['rev-parse', 'HEAD']);
    git(work, ['push', 'origin', 'pr-branch', '--quiet']);

    return { root, remote, base, head };
}

function cloneScanTarget(fixture: FetchFixture): string {
    const clone = join(fixture.root, 'scan-target');
    git(fixture.root, [
        'clone',
        '--quiet',
        '--depth',
        '1',
        '--branch',
        'pr-branch',
        pathToFileURL(fixture.remote).href,
        clone,
    ]);
    return clone;
}

function runFetchScript(script: string, scanTarget: string, base: string, head: string): SpawnSyncReturns<string> {
    const result = spawnSync('bash', ['-e', '-c', script], {
        cwd: scanTarget,
        encoding: 'utf8',
        env: {
            ...gitEnvironment(),
            BASE_SHA: base,
            HEAD_SHA: head,
        },
    });
    if (result.error) {
        throw new Error(`base fetch script failed to run: ${result.error.message}`);
    }
    return result;
}

describe('PR secret-scan immutable base fetch', () => {
    it('uses one identical script for the first attempt and its retry', () => {
        expect(FETCH_SCRIPTS.retry).toBe(FETCH_SCRIPTS.first);
    });

    it(
        'clears a stale shallow lock and completes both pinned histories',
        () => {
            const fixture = createFetchFixture();
            const scanTarget = cloneScanTarget(fixture);
            expect(git(scanTarget, ['rev-parse', '--is-shallow-repository'])).toBe('true');
            expect(hasCommit(scanTarget, fixture.base)).toBe(false);
            expect(hasCommit(scanTarget, fixture.head)).toBe(true);

            const shallowLock = join(scanTarget, '.git', 'shallow.lock');
            writeFileSync(shallowLock, 'stale\n', 'utf8');

            const result = runFetchScript(FETCH_SCRIPTS.first, scanTarget, fixture.base, fixture.head);
            expect(result.status, result.stderr).toBe(0);
            expect(existsSync(shallowLock)).toBe(false);
            expect(git(scanTarget, ['rev-parse', '--is-shallow-repository'])).toBe('false');
            expect(hasCommit(scanTarget, fixture.base)).toBe(true);
            expect(hasCommit(scanTarget, fixture.head)).toBe(true);
            expect(git(scanTarget, ['merge-base', fixture.base, fixture.head])).toBe(fixture.base);
        },
        CASE_TIMEOUT_MS
    );

    it(
        'fails closed when the pinned base commit is not on the remote',
        () => {
            const fixture = createFetchFixture();
            const scanTarget = cloneScanTarget(fixture);
            const missingBase = '1'.repeat(40);
            expect(hasCommit(scanTarget, missingBase)).toBe(false);

            const result = runFetchScript(FETCH_SCRIPTS.retry, scanTarget, missingBase, fixture.head);
            expect(result.status).not.toBe(0);
            expect(result.status).not.toBeNull();
            expect(hasCommit(scanTarget, missingBase)).toBe(false);
            expect(hasCommit(scanTarget, fixture.base)).toBe(false);
            expect(git(scanTarget, ['rev-parse', '--is-shallow-repository'])).toBe('true');
        },
        CASE_TIMEOUT_MS
    );
});
