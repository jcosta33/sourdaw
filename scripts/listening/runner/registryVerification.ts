import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { HarnessError } from './harnessError';
import { refuseUnderTest } from './hostInterlock';

/**
 * An earlier live check overwrote a real project, so a run proves it left every real
 * application location untouched: the isolated runtime scope must have absorbed everything
 * the app wrote.
 *
 * The proof is stat-only and read-only. It lists each location recursively with `lstat`
 * (a symlink inside a location is recorded, never followed; a location whose root is itself
 * a symlink is resolved once and its target walked, and the root's own stat and target are
 * compared like an entry), opens no real file except
 * `plugin-registry.json`, which it reads to hash, and writes nothing. It fails closed:
 * more than {@link ENTRY_CAP} entries in total means the locations cannot be proved
 * unchanged.
 */

/** Total entries across every location; past this the check refuses rather than pass partially. */
export const ENTRY_CAP = 20_000;

/** The most changed paths a difference reports; the total is always reported. */
export const MAX_REPORTED_CHANGES = 20;

const REGISTRY_FILE = 'plugin-registry.json';

/**
 * Where the app keeps what it must not touch during a run, by role:
 * - app data: `Application Support/{com.sourdaw.app, com.sourdaw.daw, Sourdaw, sourdaw, Electron}`
 *   (`APP_DIR_NAME` in crates/sourdaw-native/src/commands/filesystem/mod.rs:25, plus the legacy and
 *   Electron default names);
 * - caches: `Library/Caches/com.sourdaw.app` (filesystem/mod.rs:638) and `Library/Caches/Sourdaw`;
 * - logs: `Library/Logs/Sourdaw`, where Electron's default log directory is; the runtime scope
 *   redirects `userData`, `sessionData` and `logs` away from the real ones (electron/runtimeScope.ts:69-71);
 * - the default projects folder: `Documents/Sourdaw Projects` (filesystem/mod.rs:34, :761).
 */
export function realLocations(home = homedir()): string[] {
    const support = join(home, 'Library', 'Application Support');
    return [
        ...['com.sourdaw.app', 'com.sourdaw.daw', 'Sourdaw', 'sourdaw', 'Electron'].map((name) => join(support, name)),
        join(home, 'Library', 'Caches', 'com.sourdaw.app'),
        join(home, 'Library', 'Caches', 'Sourdaw'),
        join(home, 'Library', 'Logs', 'Sourdaw'),
        join(home, 'Documents', 'Sourdaw Projects'),
    ];
}

export type EntryKind = 'file' | 'directory' | 'symlink' | 'other';

export type EntryStat = { kind: EntryKind; size: number; mtimeMs: number; ino: number };

/** The only filesystem reads the check makes; a spec supplies an in-memory one. */
export type ReadOnlyFs = {
    /** `lstat`: null when the path is missing. */
    lstat: (path: string) => EntryStat | null;
    /** Resolves a location root that is a symlink; called for nothing else. Null when dangling. */
    realpath: (path: string) => string | null;
    readdir: (path: string) => string[];
    /** Called only for files named `plugin-registry.json`. */
    readFile: (path: string) => Uint8Array;
};

function kindOf(stats: Stats): EntryKind {
    if (stats.isSymbolicLink()) {
        return 'symlink';
    }
    if (stats.isDirectory()) {
        return 'directory';
    }
    return stats.isFile() ? 'file' : 'other';
}

export const realFs: ReadOnlyFs = {
    lstat: (path) => {
        const stats = lstatSafe(path);
        if (stats === null) {
            return null;
        }
        return { kind: kindOf(stats), size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino };
    },
    realpath: (path) => {
        try {
            return realpathSync(path);
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                return null;
            }
            throw error;
        }
    },
    readdir: (path) => readdirSync(path),
    readFile: (path) => readFileSync(path),
};

function lstatSafe(path: string): Stats | null {
    try {
        return lstatSync(path, { bigint: false });
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return null;
        }
        throw error;
    }
}

export type ListedEntry = EntryStat & {
    /** Set only for a file named `plugin-registry.json`. */
    sha256?: string;
};

/** The full listing of one location. It stays in memory; only a summary reaches `run.json`. */
export type LocationListing = {
    path: string;
    exists: boolean;
    /**
     * The location itself: its own lstat and, for a symlink root, the resolved target and its
     * lstat. Compared like an entry, so a replaced, retargeted or modified root is a difference.
     */
    root: { stat: EntryStat; target: string | null; targetStat: EntryStat | null } | null;
    /** Relative path to entry. */
    entries: Map<string, ListedEntry>;
};

/** What `run.json` records per location: no names and no listing. */
export type LocationSummary = {
    path: string;
    exists: boolean;
    entryCount: number;
    /** sha256 of the canonical sorted listing. */
    listingSha256: string;
    registryFiles: number;
};

type Budget = { remaining: number };

function overCap(cap: number): HarnessError {
    return new HarnessError(`cannot prove the real locations unchanged: more than ${cap} entries`);
}

function walk(
    fs: ReadOnlyFs,
    root: string,
    relative: string,
    entries: Map<string, ListedEntry>,
    budget: Budget,
    cap: number
): void {
    const directory = relative === '' ? root : join(root, relative);
    for (const name of fs.readdir(directory).sort()) {
        if (budget.remaining <= 0) {
            throw overCap(cap);
        }
        budget.remaining -= 1;
        const child = relative === '' ? name : `${relative}/${name}`;
        const stat = fs.lstat(join(root, child));
        if (stat === null) {
            // Removed between listing and stat: record nothing; the next snapshot shows the removal.
            continue;
        }
        let entry: ListedEntry = stat;
        if (stat.kind === 'file' && name === REGISTRY_FILE) {
            const sha256 = createHash('sha256')
                .update(fs.readFile(join(root, child)))
                .digest('hex');
            entry = { ...stat, sha256 };
        }
        entries.set(child, entry);
        // A symlink is never followed: it is one entry, whatever it points at.
        if (stat.kind === 'directory') {
            walk(fs, root, child, entries, budget, cap);
        }
    }
}

export function listLocation(path: string, fs: ReadOnlyFs, budget: Budget, cap: number): LocationListing {
    const entries = new Map<string, ListedEntry>();
    const stat = fs.lstat(path);
    if (stat === null) {
        return { path, exists: false, root: null, entries };
    }
    if (stat.kind === 'directory') {
        walk(fs, path, '', entries, budget, cap);
        return { path, exists: true, root: { stat, target: null, targetStat: null }, entries };
    }
    if (stat.kind !== 'symlink') {
        return { path, exists: true, root: { stat, target: null, targetStat: null }, entries };
    }
    // A symlinked root (for example a projects folder on another drive) is followed once, so
    // its contents are proved too; symlinks inside the tree are still never followed.
    const target = fs.realpath(path);
    const targetStat = target === null ? null : fs.lstat(target);
    if (target !== null && targetStat?.kind === 'directory') {
        walk(fs, target, '', entries, budget, cap);
    }
    return { path, exists: true, root: { stat, target, targetStat }, entries };
}

function rootLine(listing: LocationListing): string {
    const { root } = listing;
    if (root === null) {
        return 'absent';
    }
    const targetStat = root.targetStat === null ? 'none' : canonicalLine('', root.targetStat);
    return [canonicalLine('', root.stat), root.target ?? 'none', targetStat].join('\t');
}

/** Lists every location against one shared entry cap; throws `HarnessError` past the cap. */
export function snapshotLocations(
    paths: readonly string[],
    fs: ReadOnlyFs = realFs,
    cap = ENTRY_CAP
): LocationListing[] {
    if (fs === realFs) {
        refuseUnderTest('Listing real locations through the real filesystem');
    }
    const budget: Budget = { remaining: cap };
    return paths.map((path) => listLocation(path, fs, budget, cap));
}

function canonicalLine(path: string, entry: ListedEntry): string {
    return [path, entry.kind, entry.size, entry.mtimeMs, entry.ino, entry.sha256 ?? ''].join('\t');
}

export function summarizeLocation(listing: LocationListing): LocationSummary {
    const lines = [...listing.entries.entries()]
        .sort(([left], [right]) => (left < right ? -1 : Number(left > right)))
        .map(([path, entry]) => canonicalLine(path, entry));
    return {
        path: listing.path,
        exists: listing.exists,
        entryCount: listing.entries.size,
        listingSha256: createHash('sha256')
            .update([rootLine(listing), ...lines].join('\n'))
            .digest('hex'),
        registryFiles: Array.from(listing.entries.values()).filter((entry) => entry.sha256 !== undefined).length,
    };
}

export type RegistryDiff = {
    /** Every difference found. */
    total: number;
    /** At most {@link MAX_REPORTED_CHANGES} of them, as `<location>: <relative path> <what happened>`. */
    changed: string[];
};

function sameEntry(left: ListedEntry, right: ListedEntry): boolean {
    return canonicalLine('', left) === canonicalLine('', right);
}

function diffLocation(earlier: LocationListing, later: LocationListing, found: string[]): void {
    if (earlier.exists !== later.exists) {
        const what = earlier.exists ? 'removed' : 'created';
        found.push(`${earlier.path}: location was ${what}`);
        return;
    }
    if (rootLine(earlier) !== rootLine(later)) {
        found.push(`${earlier.path}: the location itself changed`);
    }
    for (const [path, entry] of earlier.entries) {
        const current = later.entries.get(path);
        if (current === undefined) {
            found.push(`${earlier.path}: ${path} was removed`);
        } else if (!sameEntry(entry, current)) {
            found.push(`${earlier.path}: ${path} changed`);
        }
    }
    for (const path of later.entries.keys()) {
        if (!earlier.entries.has(path)) {
            found.push(`${earlier.path}: ${path} was added`);
        }
    }
}

/** Pure: every difference between two snapshots of the same locations; `total` 0 means unchanged. */
export function diffSnapshots(before: readonly LocationListing[], after: readonly LocationListing[]): RegistryDiff {
    const found: string[] = [];
    for (const [index, earlier] of before.entries()) {
        const later = after[index];
        if (later === undefined || later.path !== earlier.path) {
            found.push(`${earlier.path}: snapshots do not line up`);
            continue;
        }
        diffLocation(earlier, later, found);
    }
    return { total: found.length, changed: found.slice(0, MAX_REPORTED_CHANGES) };
}

export type ScopeFile = { path: string; size: number };

/** Everything the app wrote under its runtime scope, relative to it, capped. */
export function listScopeFiles(root: string, limit = 400): ScopeFile[] {
    const files: ScopeFile[] = [];
    const walkScope = (directory: string): void => {
        for (const name of readdirSync(directory).sort()) {
            if (files.length >= limit) {
                return;
            }
            const full = join(directory, name);
            const stats = lstatSync(full);
            if (stats.isDirectory()) {
                walkScope(full);
            } else {
                files.push({ path: full.slice(root.length + 1), size: stats.size });
            }
        }
    };
    if (existsSync(root)) {
        walkScope(root);
    }
    return files;
}
