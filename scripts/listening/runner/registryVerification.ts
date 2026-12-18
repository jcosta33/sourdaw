import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * An earlier live check overwrote a real project, so a run proves it left every
 * real application-data location untouched: the isolated runtime scope must have
 * absorbed everything the app wrote.
 */
export function realLocations(home = homedir()): string[] {
    const support = join(home, 'Library', 'Application Support');
    return ['com.sourdaw.app', 'com.sourdaw.daw', 'Sourdaw', 'sourdaw', 'Electron'].map((name) => join(support, name));
}

export type EntrySnapshot = { name: string; size: number; mtimeMs: number; directory: boolean };

export type LocationSnapshot = {
    path: string;
    exists: boolean;
    /** Non-recursive. */
    entries: EntrySnapshot[];
    registrySha256: string | null;
};

const REGISTRY_FILE = 'plugin-registry.json';

export function snapshotLocation(path: string): LocationSnapshot {
    if (!existsSync(path)) {
        return { path, exists: false, entries: [], registrySha256: null };
    }
    const entries = readdirSync(path)
        .sort()
        .map((name): EntrySnapshot => {
            const stats = lstatSync(join(path, name));
            return { name, size: stats.size, mtimeMs: stats.mtimeMs, directory: stats.isDirectory() };
        });
    return { path, exists: true, entries, registrySha256: hashIfPresent(join(path, REGISTRY_FILE)) };
}

function hashIfPresent(file: string): string | null {
    if (!existsSync(file)) {
        return null;
    }
    return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function snapshotLocations(paths: readonly string[]): LocationSnapshot[] {
    return paths.map(snapshotLocation);
}

function describeEntry(entry: EntrySnapshot): string {
    return `${entry.name} (${entry.size} bytes, mtime ${entry.mtimeMs})`;
}

/** Pure: every difference between two snapshots of the same locations; empty means unchanged. */
export function diffSnapshots(before: readonly LocationSnapshot[], after: readonly LocationSnapshot[]): string[] {
    const problems: string[] = [];
    for (const [index, earlier] of before.entries()) {
        const later = after[index];
        if (later === undefined || later.path !== earlier.path) {
            problems.push(`${earlier.path}: snapshots do not line up`);
            continue;
        }
        if (earlier.exists !== later.exists) {
            problems.push(`${earlier.path}: ${earlier.exists ? 'was removed' : 'was created'}`);
            continue;
        }
        if (earlier.registrySha256 !== later.registrySha256) {
            problems.push(`${earlier.path}/${REGISTRY_FILE}: sha256 changed`);
        }
        problems.push(...diffEntries(earlier, later));
    }
    return problems;
}

function diffEntries(earlier: LocationSnapshot, later: LocationSnapshot): string[] {
    const problems: string[] = [];
    const before = new Map(earlier.entries.map((entry) => [entry.name, entry]));
    const after = new Map(later.entries.map((entry) => [entry.name, entry]));
    for (const [name, entry] of before) {
        const current = after.get(name);
        if (current === undefined) {
            problems.push(`${earlier.path}: ${describeEntry(entry)} was removed`);
        } else if (current.size !== entry.size || current.mtimeMs !== entry.mtimeMs) {
            problems.push(`${earlier.path}: ${describeEntry(entry)} became ${describeEntry(current)}`);
        }
    }
    for (const [name, entry] of after) {
        if (!before.has(name)) {
            problems.push(`${earlier.path}: ${describeEntry(entry)} was added`);
        }
    }
    return problems;
}

export type ScopeFile = { path: string; size: number };

/** Everything the app wrote under its runtime scope, relative to it, capped. */
export function listScopeFiles(root: string, limit = 400): ScopeFile[] {
    const files: ScopeFile[] = [];
    const walk = (directory: string): void => {
        for (const name of readdirSync(directory).sort()) {
            if (files.length >= limit) {
                return;
            }
            const full = join(directory, name);
            const stats = lstatSync(full);
            if (stats.isDirectory()) {
                walk(full);
            } else {
                files.push({ path: full.slice(root.length + 1), size: stats.size });
            }
        }
    };
    if (existsSync(root)) {
        walk(root);
    }
    return files;
}
