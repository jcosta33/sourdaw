#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    accessSync,
    constants,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BOOTSTRAP_PATH = 'scripts/trustedGithubWriteBootstrap.ts';
const TRUSTED_COMMAND_CLOSURES_PATH = 'scripts/trusted-github/command-closures.json';
const TRUSTED_RUNTIME_ENTRY_PATH = 'scripts/trusted-github/runtime.ts';
const TRUSTED_LOADER_PATH = 'scripts/trusted-github/command-closures.ts';
const TRUSTED_SNAPSHOT_PACKAGE_JSON = '{ "type": "module" }\n';
export const GITHUB_ORIGIN_URL = 'https://github.com/jcosta33/sourdaw.git';
const TRUSTED_COMMAND_NAMES = [
    'deliver',
    'issue:claim',
    'issue:release',
    'issue:migrate-status',
    'issue:handback',
    'issue:reconcile',
    'session-board',
    'lane:publish',
    'lane:resume',
    'lane:sync-parent',
    'pr:supersede',
    'review:accept',
    'review:publish',
    'review:publish:recover',
    'review:repair',
    'review:confirm',
    'review:resolve',
    'review:shadow-status',
    'pr:retire',
    'ruleset:harden',
    'branch:prune',
    'release:cut',
] as const;
type TrustedGithubWriteCommand = (typeof TRUSTED_COMMAND_NAMES)[number];
export type TrustedLauncherBinding = {
    primaryRoot: string;
    commonDir: string;
    gitPath: string;
    ghPath: string;
    psPath?: string;
    powershellPath?: string;
    pnpmPath?: string;
};
export type OriginFetchOutcome = { commit: string };
export type OriginFetchSpawn = (
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv }
) => { status: number | null; stdout: string | undefined; stderr: string | undefined };
type PinnedWriteInput = {
    command: TrustedGithubWriteCommand;
    args: string[];
    commit: string;
    binding: TrustedLauncherBinding;
    readOriginSource: (commit: string, path: string) => string;
    parseYaml?: (source: string) => Promise<unknown>;
};
type PinnedRuntimeModule = { runTrustedWriteAtPinnedCommit?: (input: PinnedWriteInput) => Promise<number> };

function isPinnedRuntimeModule(value: unknown): value is PinnedRuntimeModule {
    if (typeof value !== 'object' || value === null || !('runTrustedWriteAtPinnedCommit' in value)) {
        return false;
    }
    return typeof value.runTrustedWriteAtPinnedCommit === 'function';
}

/** Commands that fence their lock owner must put the whole command tree in one process group. */
function commandFencesItsLockOwner(command: TrustedGithubWriteCommand | undefined): boolean {
    return (
        command === 'deliver' ||
        command === 'pr:supersede' ||
        command === 'pr:retire' ||
        command === 'review:repair' ||
        command === 'review:confirm' ||
        command === 'review:accept' ||
        command === 'review:publish' ||
        command === 'review:publish:recover'
    );
}

function parseCommand(value: string | undefined): TrustedGithubWriteCommand {
    const command = TRUSTED_COMMAND_NAMES.find((candidate) => candidate === value);
    if (command !== undefined) {
        return command;
    }
    throw new Error(`usage: trustedGithubWriteBootstrap.ts <${TRUSTED_COMMAND_NAMES.join('|')}> [args...]`);
}

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function recordAt(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`${label} must be a mapping`);
    }
    return value as Record<string, unknown>;
}

function normalizedRuntimePath(path: string): boolean {
    const segments = path.split('/');
    return (
        path.startsWith('scripts/') &&
        (path.endsWith('.ts') || path === TRUSTED_COMMAND_CLOSURES_PATH) &&
        !path.includes('\\') &&
        posix.normalize(path) === path &&
        !segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    );
}

// Only the runtime file list is needed before writing the snapshot; the loader validates the rest.
function pinnedRuntimeFiles(manifestText: string): readonly string[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(manifestText);
    } catch (error) {
        throw new Error(`trusted command closures manifest is not valid JSON: ${errorDetail(error)}`, {
            cause: error,
        });
    }
    const manifest = recordAt(parsed, 'trusted command closures manifest');
    if (manifest.version !== 1) {
        throw new Error('trusted command closures manifest version must be 1');
    }
    const launcher = recordAt(manifest.launcher, 'trusted command closures launcher');
    const files = launcher.runtimeFiles;
    if (!Array.isArray(files)) {
        throw new TypeError('trusted command closures launcher runtimeFiles must be an array');
    }
    const runtimeFiles: string[] = [];
    for (const file of files) {
        if (typeof file !== 'string' || !normalizedRuntimePath(file)) {
            throw new Error('trusted command closures launcher runtimeFiles must name normalized scripts/ sources');
        }
        if (runtimeFiles.includes(file)) {
            throw new Error(`trusted command closures launcher runtimeFiles lists ${file} more than once`);
        }
        runtimeFiles.push(file);
    }
    for (const required of [TRUSTED_LOADER_PATH, TRUSTED_COMMAND_CLOSURES_PATH, TRUSTED_RUNTIME_ENTRY_PATH]) {
        if (!runtimeFiles.includes(required)) {
            throw new Error(`trusted command closures launcher runtimeFiles must include ${required}`);
        }
    }
    if (runtimeFiles.includes(BOOTSTRAP_PATH)) {
        throw new Error(`trusted command closures launcher runtimeFiles must not include ${BOOTSTRAP_PATH}`);
    }
    return runtimeFiles;
}

function writeSnapshotFile(snapshotRoot: string, path: string, source: string): void {
    if (!path.startsWith('scripts/') || posix.normalize(path) !== path || path.includes('..')) {
        throw new Error(`invalid trusted snapshot path ${path}`);
    }
    const target = resolve(snapshotRoot, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

// Only deliver parses YAML, lazily after pinning and the self-check; snapshot sources must never name it.
async function parseYaml(source: string): Promise<unknown> {
    const { parse } = await import('yaml');
    return parse(source);
}

async function main(): Promise<number> {
    const executingFile = fileURLToPath(import.meta.url);
    const launcherRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
    const command = parseCommand(process.argv[2]);
    const binding = resolveTrustedLauncherBinding(launcherRoot, process.env, command);
    const commit = fetchOriginMain(binding).commit;
    const readOriginSource = verifiedObjectReader(binding.primaryRoot, binding.gitPath);
    if (readFileSync(executingFile, 'utf8') !== readOriginSource(commit, BOOTSTRAP_PATH)) {
        throw new Error(
            [
                'protected primary launcher does not match its pinned origin/main snapshot',
                `Pinned GitHub main: ${commit}`,
                `Trusted ${command} command has not started.`,
                'Ask the designated protected-primary operator to compare the launcher with live GitHub main and follow Recovering prerequisites in .agents/skills/delivery-orchestration/references/trust-boundary.md before resuming this protected command.',
            ].join('\n')
        );
    }

    const manifestText = readOriginSource(commit, TRUSTED_COMMAND_CLOSURES_PATH);
    const runtimeFiles = pinnedRuntimeFiles(manifestText);
    const snapshotRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-launcher-'));
    try {
        writeFileSync(join(snapshotRoot, 'package.json'), TRUSTED_SNAPSHOT_PACKAGE_JSON, {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
        });
        for (const path of runtimeFiles) {
            writeSnapshotFile(snapshotRoot, path, readOriginSource(commit, path));
        }

        const loaded: unknown = createRequire(pathToFileURL(join(snapshotRoot, BOOTSTRAP_PATH)))(
            './trusted-github/runtime.ts'
        );
        const run = isPinnedRuntimeModule(loaded) ? loaded.runTrustedWriteAtPinnedCommit : undefined;
        if (typeof run !== 'function') {
            throw new TypeError('trusted runtime does not export runTrustedWriteAtPinnedCommit');
        }
        const input: PinnedWriteInput = {
            command,
            args: process.argv.slice(3),
            commit,
            binding,
            readOriginSource,
        };
        if (command === 'deliver') {
            input.parseYaml = parseYaml;
        }
        const result: unknown = await run(input);
        if (typeof result !== 'number' || !Number.isSafeInteger(result)) {
            throw new TypeError(`trusted ${command} runtime returned an invalid exit code`);
        }
        return result;
    } finally {
        rmSync(snapshotRoot, { recursive: true, force: true });
    }
}

function captureGit(repositoryRoot: string, gitPath: string, args: string[]): string {
    const result = spawnSync(gitPath, args, {
        cwd: repositoryRoot,
        env: trustedGitReadEnv(),
        encoding: 'utf8',
        shell: false,
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(result.stderr.trim() || `git failed with exit ${result.status ?? 'signal'}`);
    }
    return result.stdout;
}

// Self-contained until pin and closure validation: Git reads duplicate the identity helper's policy.
export function trustedGitReadEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = Object.assign({}, parent);
    const droppedPrefixes = ['GIT_', 'GH_', 'GITHUB_', 'SOURDAW_GITHUB_APP_', 'SOURDAW_TRUSTED_', 'NODE_'];
    for (const key of Object.keys(env)) {
        const normalizedKey = key.toUpperCase();
        if (droppedPrefixes.some((prefix) => normalizedKey.startsWith(prefix)) || normalizedKey === 'SSH_AUTH_SOCK') {
            delete env[key];
        }
    }
    env.GIT_CONFIG_GLOBAL = '/dev/null';
    env.GIT_CONFIG_SYSTEM = '/dev/null';
    env.GIT_NO_REPLACE_OBJECTS = '1';
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_SSH_COMMAND = '/usr/bin/false';
    env.GIT_SSH = '/usr/bin/false';
    env.GCM_INTERACTIVE = 'never';
    return env;
}

export function resolveTrustedExecutable(
    name: 'git' | 'gh' | 'ps',
    parent: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): string {
    const found = firstExecutableOnPath(name, parent, platform);
    if (found === undefined) {
        throw new Error(`cannot resolve trusted ${name} executable from the launcher PATH`);
    }
    return found;
}

function firstExecutableOnPath(
    name: string,
    parent: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
    suffix = platform === 'win32' ? '.exe' : ''
): string | undefined {
    for (const directory of (parent.PATH ?? '').split(platform === 'win32' ? ';' : delimiter)) {
        if (!isAbsolute(directory)) {
            continue;
        }
        const candidate = resolve(directory, `${name}${suffix}`);
        try {
            accessSync(candidate, constants.X_OK);
            return realpathSync(candidate);
        } catch {
            // An unresolvable or non-executable entry is skipped; an absolute later entry may hold it.
            continue;
        }
    }
    return undefined;
}

export function resolveTrustedPowerShellExecutable(
    parent: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): string {
    const found = firstExecutableOnPath('powershell', parent, platform);
    if (found === undefined) {
        throw new Error('cannot resolve trusted powershell executable from the launcher PATH');
    }
    return found;
}

function repositoryCommonDir(checkoutRoot: string, gitPath: string): string {
    const value = captureGit(checkoutRoot, gitPath, ['rev-parse', '--git-common-dir']).trim();
    return realpathSync(isAbsolute(value) ? value : resolve(checkoutRoot, value));
}

export function resolveTrustedLauncherBinding(
    launcherRoot: string,
    parent: NodeJS.ProcessEnv = process.env,
    command?: TrustedGithubWriteCommand,
    platform: NodeJS.Platform = process.platform
): TrustedLauncherBinding {
    const root = realpathSync(launcherRoot);
    const gitPath = resolveTrustedExecutable('git', parent, platform);
    const commonDir = repositoryCommonDir(root, gitPath);
    const primaryRoot = realpathSync(dirname(commonDir));
    if (root !== primaryRoot) {
        throw new Error('trusted GitHub writes must be launched from the protected primary checkout');
    }
    let psPath: string | undefined;
    if (platform !== 'win32' && commandFencesItsLockOwner(command)) {
        psPath = resolveTrustedExecutable('ps', parent, platform);
    }
    let powershellPath: string | undefined;
    if (platform === 'win32' && commandFencesItsLockOwner(command)) {
        powershellPath = resolveTrustedPowerShellExecutable(parent, platform);
    }
    let pnpmPath = firstExecutableOnPath('pnpm', parent, platform);
    if (pnpmPath === undefined && platform === 'win32') {
        pnpmPath = firstExecutableOnPath('pnpm', parent, platform, '.cmd');
    }
    return {
        primaryRoot,
        commonDir,
        gitPath,
        ghPath: resolveTrustedExecutable('gh', parent, platform),
        psPath,
        powershellPath,
        pnpmPath,
    };
}

// Pins main as GitHub reports it, fetching into a fresh bare repository backed by the primary's
// object store; every object read for that commit is hashed by `verifiedObjectReader`.
const PINNED_REF = 'refs/pinned/main';
const SEED_REF = 'refs/pinned/seed';
const PIN_REPOSITORY_CONFIG: readonly (readonly [string, string])[] = [
    ['gc.auto', '0'],
    ['maintenance.auto', 'false'],
    ['fetch.writeCommitGraph', 'false'],
    ['core.askPass', ''],
];

function refuseOriginPin(reason: string): never {
    throw new Error(
        `cannot pin origin/main from GitHub: ${reason}; refusing to run a trusted write from an unverified snapshot`
    );
}

function spawnDiagnostic(result: { status: number | null; stderr: string | undefined }, label: string): string {
    const detail = result.stderr?.trim();
    return detail === undefined || detail === ''
        ? `${label} failed without diagnostics (exit ${result.status ?? 'signal'})`
        : `${label} failed: ${detail}`;
}

function reportedMainCommit(stdout: string | undefined): string {
    const lines = (stdout ?? '').split('\n').filter((line) => line !== '');
    const match = lines.length === 1 ? /^([0-9a-f]{40})\trefs\/heads\/main$/u.exec(lines[0] ?? '') : null;
    if (match?.[1] === undefined) {
        refuseOriginPin('git ls-remote did not report exactly one refs/heads/main');
    }
    return match[1];
}

export function fetchOriginMain(
    input: { gitPath: string; primaryRoot: string; commonDir: string },
    spawn: OriginFetchSpawn = (command, args, options) => spawnSync(command, args, { ...options, encoding: 'utf8' })
): OriginFetchOutcome {
    const pinRepository = mkdtempSync(join(tmpdir(), 'sourdaw-origin-pin-'));
    try {
        const pinEnv: NodeJS.ProcessEnv = {
            ...trustedGitReadEnv(),
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_DIR: pinRepository,
            GIT_OBJECT_DIRECTORY: join(input.commonDir, 'objects'),
        };
        const pinGit = (args: string[]) => spawn(input.gitPath, args, { cwd: pinRepository, env: pinEnv });
        const primaryGit = (args: string[]) =>
            spawn(input.gitPath, args, { cwd: input.primaryRoot, env: trustedGitReadEnv() });
        const required = (args: string[], label: string) => {
            const result = pinGit(args);
            if (result.status !== 0) {
                refuseOriginPin(spawnDiagnostic(result, label));
            }
            return result;
        };
        required(['init', '--quiet', '--bare', '--template='], 'creating the pin repository');
        for (const [key, value] of PIN_REPOSITORY_CONFIG) {
            required(['config', key, value], 'configuring the pin repository');
        }
        seedNegotiationHint(primaryGit, pinGit);
        const commit = reportedMainCommit(
            required(['ls-remote', GITHUB_ORIGIN_URL, 'refs/heads/main'], 'git ls-remote').stdout
        );
        required(
            [
                'fetch',
                '--no-tags',
                '--no-auto-gc',
                '--no-write-fetch-head',
                GITHUB_ORIGIN_URL,
                `+refs/heads/main:${PINNED_REF}`,
            ],
            'git fetch'
        );
        required(['cat-file', '-e', `${commit}^{commit}`], `verifying ${commit}`);
        const tracked = primaryGit([
            '-c',
            'core.hooksPath=/dev/null',
            'update-ref',
            '--no-deref',
            'refs/remotes/origin/main',
            commit,
        ]);
        if (tracked.status !== 0) {
            refuseOriginPin(spawnDiagnostic(tracked, 'updating the tracking ref'));
        }
        return { commit };
    } finally {
        rmSync(pinRepository, { recursive: true, force: true });
    }
}

function seedNegotiationHint(
    primaryGit: (args: string[]) => ReturnType<OriginFetchSpawn>,
    pinGit: (args: string[]) => ReturnType<OriginFetchSpawn>
): void {
    const hint = primaryGit(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}']);
    const seed = (hint.stdout ?? '').trim();
    if (hint.status !== 0 || !/^[0-9a-f]{40}$/u.test(seed)) {
        return;
    }
    if (pinGit(['cat-file', '-e', `${seed}^{commit}`]).status !== 0) {
        return;
    }
    pinGit(['update-ref', SEED_REF, seed]);
}

type GitObjectType = 'commit' | 'tree' | 'blob';

// Git does not re-hash loose objects and fetch skips stored ones, so a lane can plant forged bytes
// under a real id; every object read from the pinned commit through each tree to the blob is hashed.
export function verifiedObjectReader(
    repositoryRoot: string,
    gitPath: string
): (commit: string, path: string) => string {
    const env = trustedGitReadEnv();
    let objectFormatChecked = false;
    const trees = new Map<string, Map<string, { mode: string; id: string }>>();
    const commitTrees = new Map<string, string>();

    const readObject = (type: GitObjectType, id: string): Buffer => {
        const result = spawnSync(gitPath, ['cat-file', type, id], {
            cwd: repositoryRoot,
            env,
            shell: false,
            maxBuffer: 64 * 1024 * 1024,
        });
        if (result.error !== undefined) {
            throw result.error;
        }
        if (result.status !== 0) {
            throw new Error(result.stderr.toString().trim() || `git cat-file ${type} ${id} failed`);
        }
        const header = Buffer.from(`${type} ${String(result.stdout.length)}\0`);
        const actual = createHash('sha1').update(header).update(result.stdout).digest('hex');
        if (actual !== id) {
            throw new Error(`${type} object ${id} hashes to ${actual}; refusing to run a forged pinned source`);
        }
        return result.stdout;
    };

    const treeEntries = (id: string): Map<string, { mode: string; id: string }> => {
        const cached = trees.get(id);
        if (cached !== undefined) {
            return cached;
        }
        const raw = readObject('tree', id);
        const entries = new Map<string, { mode: string; id: string }>();
        let offset = 0;
        while (offset < raw.length) {
            const space = raw.indexOf(0x20, offset);
            const nul = raw.indexOf(0, space + 1);
            if (space === -1 || nul === -1 || nul + 21 > raw.length) {
                throw new Error(`tree object ${id} is malformed`);
            }
            entries.set(raw.subarray(space + 1, nul).toString('utf8'), {
                mode: raw.subarray(offset, space).toString('ascii'),
                id: raw.subarray(nul + 1, nul + 21).toString('hex'),
            });
            offset = nul + 21;
        }
        trees.set(id, entries);
        return entries;
    };

    const assertSha1Repository = () => {
        if (objectFormatChecked) {
            return;
        }
        const format = captureGit(repositoryRoot, gitPath, ['rev-parse', '--show-object-format']).trim();
        if (format !== 'sha1') {
            throw new Error(`repository object format is ${format}; the launcher verifies only sha1 objects`);
        }
        objectFormatChecked = true;
    };

    const commitTree = (commit: string): string => {
        const cached = commitTrees.get(commit);
        if (cached !== undefined) {
            return cached;
        }
        const tree = /^tree ([0-9a-f]{40})\n/u.exec(readObject('commit', commit).toString('latin1'))?.[1];
        if (tree === undefined) {
            throw new Error(`commit object ${commit} names no tree`);
        }
        commitTrees.set(commit, tree);
        return tree;
    };

    return (commit, path) => {
        assertSha1Repository();
        const components = path.split('/');
        let current = commitTree(commit);
        for (const [index, component] of components.entries()) {
            const entry = treeEntries(current).get(component);
            const last = index === components.length - 1;
            const expected = last ? entry?.mode === '100644' || entry?.mode === '100755' : entry?.mode === '40000';
            if (entry === undefined || !expected) {
                throw new Error(`${path} is not a regular file at ${commit}`);
            }
            current = entry.id;
        }
        return readObject('blob', current).toString('utf8');
    };
}

export function reportLauncherFailure(error: unknown): void {
    // Matched by name: the class lives in the pinned snapshot, which the launcher cannot import.
    if (error instanceof Error && error.name === 'TrustedSnapshotExitError') {
        return;
    }
    console.error(errorDetail(error));
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    void main().then(
        (code) => process.exit(code),
        (error: unknown) => {
            reportLauncherFailure(error);
            process.exit(1);
        }
    );
}
