import { posix } from 'node:path';

import manifestSource from './command-closures.json' with { type: 'json' };

export const BOOTSTRAP_PATH = 'scripts/trustedGithubWriteBootstrap.ts';
export const TRUSTED_COMMAND_CLOSURES_PATH = 'scripts/trusted-github/command-closures.json';
export const TRUSTED_RUNTIME_ENTRY_PATH = 'scripts/trusted-github/runtime.ts';
export const TRUSTED_LOADER_PATH = 'scripts/trusted-github/command-closures.ts';

export type TrustedGithubWriteCommand =
    | 'deliver'
    | 'issue:claim'
    | 'issue:release'
    | 'issue:migrate-status'
    | 'issue:handback'
    | 'issue:reconcile'
    | 'session-board'
    | 'lane:publish'
    | 'lane:resume'
    | 'lane:sync-parent'
    | 'pr:supersede'
    | 'review:accept'
    | 'review:publish'
    | 'review:publish:recover'
    | 'review:repair'
    | 'review:confirm'
    | 'review:resolve'
    | 'review:shadow-status'
    | 'pr:retire'
    | 'ruleset:harden'
    | 'branch:prune'
    | 'release:cut';

const TRUSTED_GITHUB_WRITE_COMMANDS: readonly TrustedGithubWriteCommand[] = [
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
];

const REQUIRED_RUNTIME_FILES: readonly string[] = [
    TRUSTED_LOADER_PATH,
    TRUSTED_COMMAND_CLOSURES_PATH,
    'scripts/trusted-github/source-graph.ts',
    'scripts/trusted-github/import-scan.ts',
    'scripts/trusted-github/source-lexer.ts',
    'scripts/trusted-github/snapshot-runner.ts',
    'scripts/trusted-github/gate-workflow.ts',
    TRUSTED_RUNTIME_ENTRY_PATH,
];

const GROUP_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/u;
const RUNNER_NAME_PATTERN = /^run[A-Za-z0-9_$]+$/u;

export type TrustedGithubWriteCommandEntry = { path: string; runner: string };

export type TrustedCommandClosureTable = {
    dependencyGraphs: Record<TrustedGithubWriteCommand, readonly string[]>;
    entries: Record<TrustedGithubWriteCommand, TrustedGithubWriteCommandEntry>;
    runtimeFiles: readonly string[];
};

/**
 * Validates the manifest as data and builds the command tables the launcher and snapshot modules
 * read. The manifest is never imported as executable code, and every closure begins with the
 * launcher and the command entry and ends with the complete launcher runtime file set.
 *
 * A per-command file or group may not name the launcher, a launcher runtime file, an unnormalized
 * path, or an unknown group. Every command must list its own entry, every command key must be one
 * of the trusted commands, and every runtime file required by the launcher foundation must be
 * present. The static import closure is checked separately against these declarations, so an
 * omitted module that is actually imported is refused at run time and reddens the closure spec.
 */
export function parseTrustedCommandClosures(value: unknown): TrustedCommandClosureTable {
    const manifest = recordAt(value, 'command closures manifest');
    assertExactKeys(manifest, ['version', 'launcher', 'groups', 'commands'], 'command closures manifest');
    if (manifest.version !== 1) {
        throw new Error('command closures manifest version must be 1');
    }

    const runtimeFiles = parseLauncherRuntimeFiles(manifest);
    const runtimeSet = new Set(runtimeFiles);
    const groups = parseGroups(manifest.groups, runtimeSet);
    const { dependencyGraphs, entries } = parseCommands(manifest.commands, runtimeSet, groups, runtimeFiles);
    return { dependencyGraphs, entries, runtimeFiles };
}

function parseLauncherRuntimeFiles(manifest: Record<string, unknown>): readonly string[] {
    const launcher = recordAt(manifest.launcher, 'command closures launcher');
    assertExactKeys(launcher, ['entry', 'runtimeEntry', 'loader', 'runtimeFiles'], 'command closures launcher');
    if (launcher.entry !== BOOTSTRAP_PATH) {
        throw new Error(`command closures launcher entry must be ${BOOTSTRAP_PATH}`);
    }
    if (launcher.runtimeEntry !== TRUSTED_RUNTIME_ENTRY_PATH) {
        throw new Error(`command closures launcher runtimeEntry must be ${TRUSTED_RUNTIME_ENTRY_PATH}`);
    }
    if (launcher.loader !== TRUSTED_LOADER_PATH) {
        throw new Error(`command closures launcher loader must be ${TRUSTED_LOADER_PATH}`);
    }
    const runtimeFiles = parsePathList(launcher.runtimeFiles, 'command closures launcher runtimeFiles');
    assertUnique(runtimeFiles, 'command closures launcher runtimeFiles');
    for (const required of REQUIRED_RUNTIME_FILES) {
        if (!runtimeFiles.includes(required)) {
            throw new Error(`command closures launcher runtimeFiles must include ${required}`);
        }
    }
    if (runtimeFiles.includes(BOOTSTRAP_PATH)) {
        throw new Error(`command closures launcher runtimeFiles must not include ${BOOTSTRAP_PATH}`);
    }
    return runtimeFiles;
}

function parseGroups(value: unknown, runtimeSet: ReadonlySet<string>): Map<string, readonly string[]> {
    const groupRecord = recordAt(value, 'command closures groups');
    const rawGroups = new Map<string, readonly string[]>();
    for (const [name, tokens] of Object.entries(groupRecord)) {
        if (!GROUP_NAME_PATTERN.test(name)) {
            throw new Error(`command closures group name ${name} is not a name`);
        }
        rawGroups.set(name, parseTokenList(tokens, `command closures group ${name}`));
    }

    const groups = new Map<string, readonly string[]>();
    const resolveGroup = (name: string, trail: readonly string[]): readonly string[] => {
        const cached = groups.get(name);
        if (cached !== undefined) {
            return cached;
        }
        const raw = rawGroups.get(name);
        if (raw === undefined) {
            throw new Error(`command closures reference unknown group ${name}`);
        }
        if (trail.includes(name)) {
            throw new Error(`command closures groups form a cycle at ${[...trail, name].join(' -> ')}`);
        }
        const resolved: string[] = [];
        for (const token of raw) {
            if (token.startsWith('@')) {
                resolved.push(...resolveGroup(token.slice(1), [...trail, name]));
            } else {
                resolved.push(token);
            }
        }
        for (const path of resolved) {
            if (path === BOOTSTRAP_PATH || runtimeSet.has(path)) {
                throw new Error(`command closures group ${name} names launcher file ${path}`);
            }
        }
        assertUnique(resolved, `command closures group ${name}`);
        groups.set(name, resolved);
        return resolved;
    };
    for (const name of rawGroups.keys()) {
        resolveGroup(name, []);
    }
    return groups;
}

function parseCommands(
    value: unknown,
    runtimeSet: ReadonlySet<string>,
    groups: ReadonlyMap<string, readonly string[]>,
    runtimeFiles: readonly string[]
): Pick<TrustedCommandClosureTable, 'dependencyGraphs' | 'entries'> {
    const expandTokens = (tokens: readonly string[], label: string): string[] => {
        const resolved: string[] = [];
        for (const token of tokens) {
            if (token.startsWith('@')) {
                const group = groups.get(token.slice(1));
                if (group === undefined) {
                    throw new Error(`${label} references unknown group ${token.slice(1)}`);
                }
                resolved.push(...group);
            } else {
                resolved.push(token);
            }
        }
        return resolved;
    };

    const commandRecord = recordAt(value, 'command closures commands');
    assertExactKeys(commandRecord, TRUSTED_GITHUB_WRITE_COMMANDS, 'command closures commands');
    const dependencyGraphs = {} as Record<TrustedGithubWriteCommand, readonly string[]>;
    const entries = {} as Record<TrustedGithubWriteCommand, TrustedGithubWriteCommandEntry>;
    for (const [name, entryValue] of Object.entries(commandRecord)) {
        const command = name as TrustedGithubWriteCommand;
        const commandValue = recordAt(entryValue, `command closures command ${command}`);
        assertExactKeys(commandValue, ['entry', 'runner', 'files'], `command closures command ${command}`);
        const entry = scriptPath(commandValue.entry, `command closures command ${command} entry`);
        if (entry === BOOTSTRAP_PATH || runtimeSet.has(entry)) {
            throw new Error(`command closures command ${command} entry must not be a launcher file`);
        }
        if (typeof commandValue.runner !== 'string' || !RUNNER_NAME_PATTERN.test(commandValue.runner)) {
            throw new Error(`command closures command ${command} runner is not a runner name`);
        }
        const tokens = parseTokenList(commandValue.files, `command closures command ${command} files`);
        const files = expandTokens(tokens, `command closures command ${command} files`);
        assertUnique(files, `command closures command ${command} files`);
        if (!files.includes(entry)) {
            throw new Error(`command closures command ${command} files must list its entry ${entry}`);
        }
        for (const path of files) {
            if (path === BOOTSTRAP_PATH || runtimeSet.has(path)) {
                throw new Error(`command closures command ${command} files must not name launcher file ${path}`);
            }
        }
        const graph = [BOOTSTRAP_PATH, entry, ...files.filter((path) => path !== entry), ...runtimeFiles];
        assertUnique(graph, `command closures command ${command} closure`);
        dependencyGraphs[command] = graph;
        entries[command] = { path: entry, runner: commandValue.runner };
    }
    return { dependencyGraphs, entries };
}

function recordAt(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`${label} must be a mapping`);
    }
    return value as Record<string, unknown>;
}

function assertExactKeys(record: Record<string, unknown>, expected: readonly string[], label: string): void {
    const expectedSet = new Set(expected);
    for (const key of Object.keys(record)) {
        if (!expectedSet.has(key)) {
            throw new Error(`${label} has unexpected key ${key}`);
        }
    }
    for (const key of expected) {
        if (!Object.hasOwn(record, key)) {
            throw new Error(`${label} is missing key ${key}`);
        }
    }
}

function assertUnique(paths: readonly string[], label: string): void {
    const seen = new Set<string>();
    for (const path of paths) {
        if (seen.has(path)) {
            throw new Error(`${label} lists ${path} more than once`);
        }
        seen.add(path);
    }
}

function scriptPath(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`${label} must be a script path`);
    }
    const segments = value.split('/');
    if (
        !value.startsWith('scripts/') ||
        !value.endsWith('.ts') ||
        value.includes('\\') ||
        posix.normalize(value) !== value ||
        segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
        throw new Error(`${label} must be a normalized scripts/ source path, got ${value}`);
    }
    return value;
}

function runtimeFilePath(value: unknown, label: string): string {
    if (value === TRUSTED_COMMAND_CLOSURES_PATH) {
        return value;
    }
    return scriptPath(value, label);
}

function parsePathList(value: unknown, label: string): string[] {
    if (!Array.isArray(value)) {
        throw new TypeError(`${label} must be an array`);
    }
    return value.map((item, index) => runtimeFilePath(item, `${label}[${String(index)}]`));
}

function parseTokenList(value: unknown, label: string): string[] {
    if (!Array.isArray(value)) {
        throw new TypeError(`${label} must be an array`);
    }
    return value.map((item, index) => {
        if (typeof item !== 'string' || item.length === 0) {
            throw new Error(`${label}[${String(index)}] must be a path or group reference`);
        }
        if (!item.startsWith('@')) {
            return scriptPath(item, `${label}[${String(index)}]`);
        }
        const name = item.slice(1);
        if (!GROUP_NAME_PATTERN.test(name)) {
            throw new Error(`${label}[${String(index)}] names an invalid group ${item}`);
        }
        return item;
    });
}

const manifest = parseTrustedCommandClosures(manifestSource);

export const trustedDependencyGraphs = manifest.dependencyGraphs;
export const commandEntries = manifest.entries;
export const trustedLauncherRuntimeFiles = manifest.runtimeFiles;

export function trustedDependencyPaths(command: TrustedGithubWriteCommand): readonly string[] {
    return trustedDependencyGraphs[command];
}
