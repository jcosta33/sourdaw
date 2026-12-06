import { randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { resolvePrimaryRoot, spawnCapture } from './githubAppIdentity.ts';
import { canonicalPath, containsPath, fail } from './prContract.ts';

const RECORD_FILE = 'sourdaw-custom-lane.json';
const UNSAFE_PATH = /[\x00-\x1f\x7f]/;

export function isCustomLaneId(value: unknown): value is string {
    return typeof value === 'string' && /^custom-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

function pathStat(path: string) {
    return lstatSync(path, { throwIfNoEntry: false });
}

function canonicalDestination(path: string): string {
    const parent = dirname(path);
    if (pathStat(path) !== undefined || parent === path) {
        return realpathSync(path);
    }
    return join(canonicalDestination(parent), basename(path));
}

function nestedInRepository(path: string): boolean {
    for (let parent = dirname(path); ; parent = dirname(parent)) {
        if (
            pathStat(join(parent, '.git')) !== undefined ||
            (pathStat(join(parent, 'HEAD'))?.isFile() === true &&
                pathStat(join(parent, 'objects'))?.isDirectory() === true &&
                pathStat(join(parent, 'refs'))?.isDirectory() === true)
        ) {
            return true;
        }
        if (dirname(parent) === parent) {
            return false;
        }
    }
}

function managedWorktreeParent(primaryRoot: string): string {
    return join(primaryRoot, '.agents', 'worktrees');
}

function safeExternalPath(primaryRoot: string, path: string): boolean {
    return (
        isAbsolute(path) &&
        !UNSAFE_PATH.test(path) &&
        !containsPath(primaryRoot, path) &&
        !containsPath(path, primaryRoot) &&
        canonicalDestination(path) === path &&
        !nestedInRepository(path)
    );
}

export function resolveExplicitLanePath(requested: string, primaryRoot: string, registered: readonly string[]): string {
    if (!isAbsolute(requested) || UNSAFE_PATH.test(requested)) {
        fail('--path requires an absolute checkout path without control characters');
    }
    const absolute = resolve(requested);
    if (pathStat(absolute) !== undefined) {
        fail(`lane already exists: ${absolute}`);
    }
    const target = canonicalDestination(absolute);
    if (UNSAFE_PATH.test(target)) {
        fail('--path must resolve to a checkout path without control characters');
    }
    if (
        registered.some((path) => {
            const worktree = canonicalPath(path, realpathSync);
            return worktree !== primaryRoot && (containsPath(worktree, target) || containsPath(target, worktree));
        })
    ) {
        fail('--path overlaps a registered worktree');
    }
    if (containsPath(primaryRoot, absolute) || containsPath(primaryRoot, target)) {
        if (dirname(target) !== managedWorktreeParent(primaryRoot)) {
            fail('--path inside the primary checkout must be a direct child of .agents/worktrees');
        }
        if (isCustomLaneId(basename(target))) {
            fail('--path basename is reserved for explicit external lane receipts');
        }
    } else if (!safeExternalPath(primaryRoot, target)) {
        fail('--path must be outside the primary checkout and other Git repositories');
    }
    return target;
}

function readRegularText(path: string): string | undefined {
    const info = pathStat(path);
    if (info === undefined) {
        return undefined;
    }
    if (!info.isFile() || info.size > 16_384) {
        fail(`invalid worktree registration file: ${path}`);
    }
    return readFileSync(path, {
        encoding: 'utf8',
        flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    }).replace(/\r?\n$/, '');
}

function directoryIdentity(path: string): string | undefined {
    const entry = pathStat(path);
    if (!entry?.isDirectory() || realpathSync(path) !== path) {
        return undefined;
    }
    return JSON.stringify([entry.dev, entry.ino, entry.birthtimeMs]);
}

function customLaneBinding(primaryRoot: string, path: string) {
    if (containsPath(path, primaryRoot)) {
        return undefined;
    }
    const checkout = directoryIdentity(path);
    if (checkout === undefined) {
        return undefined;
    }
    const gitfile = join(path, '.git');
    if (pathStat(gitfile)?.isFile() !== true) {
        return undefined;
    }
    const pointer = readRegularText(gitfile);
    if (pointer === undefined || !pointer.startsWith('gitdir: ')) {
        return undefined;
    }
    const gitdir = resolve(path, pointer.slice('gitdir: '.length));
    if (dirname(gitdir) !== join(primaryRoot, '.git', 'worktrees')) {
        return undefined;
    }
    const administration = directoryIdentity(gitdir);
    if (administration === undefined) {
        return undefined;
    }
    const backlink = readRegularText(join(gitdir, 'gitdir'));
    if (backlink === undefined || resolve(gitdir, backlink) !== join(path, '.git')) {
        return undefined;
    }
    return { primaryRoot, path, checkout, gitdir, administration };
}

/** Git removes this record with its worktree registration. A moved or replaced directory cannot inherit it. */
export function registerCustomLane(primaryRoot: string, path: string): void {
    if (dirname(path) === managedWorktreeParent(primaryRoot)) {
        return;
    }
    const binding = customLaneBinding(primaryRoot, path);
    if (binding === undefined || !safeExternalPath(primaryRoot, path)) {
        fail(`cannot bind the explicit lane to a registered Git worktree: ${path}`);
    }
    writeFileSync(join(binding.gitdir, RECORD_FILE), `${JSON.stringify({ binding, id: `custom-${randomUUID()}` })}\n`, {
        flag: 'wx',
        mode: 0o600,
    });
}

export function readCustomLaneId(primaryRoot: string, path: string): string | undefined {
    const binding = customLaneBinding(primaryRoot, path);
    if (binding === undefined) {
        return undefined;
    }
    const text = readRegularText(join(binding.gitdir, RECORD_FILE));
    if (text === undefined) {
        return undefined;
    }
    const record: unknown = JSON.parse(text);
    if (
        record === null ||
        typeof record !== 'object' ||
        !('id' in record) ||
        !isCustomLaneId(record.id) ||
        !('binding' in record) ||
        JSON.stringify(record.binding) !== JSON.stringify(binding) ||
        !safeExternalPath(primaryRoot, path)
    ) {
        fail(`explicit lane registration does not match the live worktree: ${path}`);
    }
    return record.id;
}

/** Only a previously bound cleanup receipt may refer to an absent external directory. */
export function isCustomCleanupPath(primaryRoot: string, path: string, id: unknown): boolean {
    return isCustomLaneId(id) && safeExternalPath(primaryRoot, path);
}

export function hasNestedWorktree(parent: string, worktrees: readonly { path: string }[]): boolean {
    return worktrees.some(({ path }) => {
        const candidate = canonicalPath(path, realpathSync);
        return candidate !== parent && containsPath(parent, candidate);
    });
}

export type CustomLaneBinding = { primaryRoot: string; id: string };

export function customLaneStillBound(
    lane: { path: string; customLane?: CustomLaneBinding },
    worktrees: readonly { path: string }[]
): boolean {
    return (
        lane.customLane === undefined ||
        (readCustomLaneId(lane.customLane.primaryRoot, lane.path) === lane.customLane.id &&
            !hasNestedWorktree(lane.path, worktrees))
    );
}

export type DetectedLane = {
    primaryRoot: string;
    laneName: string;
    branch: string;
    headSha: string;
    worktreePath: string;
};

const defaultCapture = (command: string, args: string[], cwd?: string): string =>
    spawnCapture(command, args, { cwd, trim: false });

export function detectAuthorLane(
    cwd: string = process.cwd(),
    capture: (command: string, args: string[], cwd?: string) => string = defaultCapture,
    resolveExisting: (path: string) => string = realpathSync
): DetectedLane | undefined {
    let primaryRoot: string;
    let toplevel: string;
    try {
        primaryRoot = resolvePrimaryRoot(capture, cwd, resolveExisting);
        toplevel = capture('git', ['rev-parse', '--show-toplevel'], cwd).replace(/\r?\n$/, '');
    } catch {
        return undefined;
    }
    const canonicalCwd = canonicalPath(cwd, resolveExisting);
    const canonicalToplevel = canonicalPath(toplevel, resolveExisting);
    if (!containsPath(canonicalToplevel, canonicalCwd)) {
        return undefined;
    }
    const worktreesDir = canonicalPath(managedWorktreeParent(primaryRoot), resolveExisting);
    const managed = containsPath(worktreesDir, canonicalToplevel) && canonicalToplevel !== worktreesDir;
    // An invalid registration is a refusal. Running the command without a receipt would bypass
    // verification recovery for that lane.
    const laneName = readCustomLaneId(primaryRoot, canonicalToplevel) ?? (managed ? basename(toplevel) : undefined);
    if (laneName === undefined) {
        return undefined;
    }
    try {
        const branch = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim();
        const headSha = capture('git', ['rev-parse', 'HEAD'], cwd).trim();
        return {
            primaryRoot,
            laneName,
            branch,
            headSha,
            worktreePath: managed ? toplevel : canonicalToplevel,
        };
    } catch {
        return undefined;
    }
}
