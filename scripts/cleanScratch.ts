import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Stats } from 'node:fs';

/**
 * Removes stale agent scratch from a fixed set of roots. The roots, name rules and age
 * threshold are constants: the CLI accepts no path or tuning argument, so the checked-in
 * Claude Code deny rules for `rm -rf`, `find -delete` and friends stay unchanged while
 * agents still have one trusted way to clear scratch. See docs/agent-artifacts.md.
 */

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const LSOF_MAX_BUFFER = 512 * 1024 * 1024;
const USAGE = 'Usage: node scripts/cleanScratch.ts [--apply]\n';

export type ScratchRoot = {
    path: string;
    matches: (name: string) => boolean;
    allowsDirectories: boolean;
};

export type PlannedDeletion = {
    path: string;
    isDirectory: boolean;
    bytes: number;
    mtimeMs: number;
    dev: number;
};

export type ScratchSkip = { path: string; reason: string };

export type ScratchPlan = { deletions: PlannedDeletion[]; skips: ScratchSkip[] };

export type CleanScratchArgs = { kind: 'dryRun' } | { kind: 'apply' } | { kind: 'usage' };

export type OpenPathCensus = { ok: true; paths: string[] } | { ok: false; reason: string };

export type ApplyResult = { deleted: PlannedDeletion[]; freedBytes: number; failures: ScratchSkip[] };

type TreeScan = { newestMtimeMs: number; hasGit: boolean; bytes: number; crossesFilesystem: boolean };

export function defaultScratchRoots(home: string): ScratchRoot[] {
    return [
        {
            path: '/private/tmp',
            matches: (name) => name.startsWith('sourdaw-') || name.startsWith('lanes-'),
            allowsDirectories: true,
        },
        {
            path: join(home, '.cache', 'gh'),
            matches: (name) => /^run-log-\d+-\d+\.zip$/.test(name),
            allowsDirectories: false,
        },
    ];
}

export function parseCleanScratchArgs(argv: readonly string[]): CleanScratchArgs {
    if (argv.length === 0) {
        return { kind: 'dryRun' };
    }
    if (argv.length === 1 && argv[0] === '--apply') {
        return { kind: 'apply' };
    }
    return { kind: 'usage' };
}

/** lsof reports macOS aliases such as /tmp and /var by their link name on some descriptors. */
export function normalizeOpenPath(path: string, platform: NodeJS.Platform): string {
    if (platform !== 'darwin') {
        return path;
    }
    for (const alias of ['/tmp', '/var', '/etc']) {
        if (path === alias || path.startsWith(`${alias}/`)) {
            return `/private${path}`;
        }
    }
    return path;
}

/** Returns every absolute `n` field of `lsof -F n` output, or undefined when the output is not lsof field output. */
export function parseLsofPaths(output: string): string[] | undefined {
    const lines = output.split('\n');
    if (!lines.some((line) => line.startsWith('p'))) {
        return undefined;
    }
    const paths: string[] = [];
    for (const line of lines) {
        if (line.startsWith('n/')) {
            paths.push(line.slice(1));
        }
    }
    return paths;
}

export function readOpenPathCensus(platform: NodeJS.Platform = process.platform): OpenPathCensus {
    const result = spawnSync('lsof', ['-n', '-P', '-w', '-F', 'n'], {
        encoding: 'utf8',
        maxBuffer: LSOF_MAX_BUFFER,
    });
    if (result.error !== undefined) {
        return { ok: false, reason: `lsof could not run: ${result.error.message}` };
    }
    // lsof exits 1 when it could not read some process; trust that only when it still produced output.
    if (result.status !== 0 && result.stdout.length === 0) {
        return { ok: false, reason: `lsof exited ${String(result.status)} with no output` };
    }
    const paths = parseLsofPaths(result.stdout);
    if (paths === undefined) {
        return { ok: false, reason: 'lsof output was not in field format' };
    }
    return { ok: true, paths: paths.map((path) => normalizeOpenPath(path, platform)) };
}

function isInUse(entryPath: string, openPaths: readonly string[]): boolean {
    return openPaths.some((open) => open === entryPath || open.startsWith(`${entryPath}/`));
}

/**
 * Walks with lstat only, so a symlink is measured and never followed. Any error propagates.
 * A node on another device is a mount point; the walk stops there so a mounted volume is
 * never read, and the caller refuses the whole entry.
 */
function scanTree(path: string, stats: Stats, rootDev: number): TreeScan {
    const scan: TreeScan = {
        newestMtimeMs: stats.mtimeMs,
        hasGit: false,
        bytes: stats.size,
        crossesFilesystem: stats.dev !== rootDev,
    };
    if (scan.crossesFilesystem || !stats.isDirectory()) {
        return scan;
    }
    for (const name of readdirSync(path)) {
        if (name === '.git') {
            scan.hasGit = true;
        }
        const child = join(path, name);
        const childScan = scanTree(child, lstatSync(child), rootDev);
        scan.newestMtimeMs = Math.max(scan.newestMtimeMs, childScan.newestMtimeMs);
        scan.hasGit = scan.hasGit || childScan.hasGit;
        scan.bytes += childScan.bytes;
        if (childScan.crossesFilesystem) {
            scan.crossesFilesystem = true;
            break;
        }
    }
    return scan;
}

function planEntry(
    entryPath: string,
    root: ScratchRoot,
    context: { now: number; uid: number; openPaths: readonly string[]; rootDev: number }
): PlannedDeletion | ScratchSkip {
    const skip = (reason: string): ScratchSkip => ({ path: entryPath, reason });
    let stats: Stats;
    try {
        stats = lstatSync(entryPath);
    } catch (error) {
        return skip(`cannot stat: ${describeError(error)}`);
    }
    if (stats.isSymbolicLink()) {
        return skip('symlink');
    }
    const isDirectory = stats.isDirectory();
    if (!stats.isFile() && !(isDirectory && root.allowsDirectories)) {
        return skip('not an eligible file type');
    }
    if (stats.uid !== context.uid) {
        return skip('not owned by the current user');
    }
    let scan: TreeScan;
    try {
        scan = scanTree(entryPath, stats, context.rootDev);
    } catch (error) {
        return skip(`cannot scan tree: ${describeError(error)}`);
    }
    if (scan.crossesFilesystem) {
        return skip('crosses a filesystem boundary');
    }
    if (scan.hasGit) {
        return skip('contains a git checkout');
    }
    if (context.now - scan.newestMtimeMs <= STALE_AFTER_MS) {
        return skip('modified within the last 24 hours');
    }
    if (isInUse(entryPath, context.openPaths)) {
        return skip('open handle');
    }
    return { path: entryPath, isDirectory, bytes: scan.bytes, mtimeMs: stats.mtimeMs, dev: stats.dev };
}

function isDeletion(outcome: PlannedDeletion | ScratchSkip): outcome is PlannedDeletion {
    return 'bytes' in outcome;
}

/**
 * `roots[].path` is resolved here; the planner never recurses into a root for candidates.
 * `rootDev` exists so a spec can stand in for a mount point; the CLI never passes it.
 */
export function planScratchCleanup(options: {
    roots: readonly ScratchRoot[];
    now: number;
    uid: number;
    openPaths: readonly string[];
    rootDev?: number;
}): ScratchPlan {
    const plan: ScratchPlan = { deletions: [], skips: [] };
    for (const root of options.roots) {
        let realRoot: string;
        let names: string[];
        let rootDev: number;
        try {
            const rootStats = lstatSync(root.path);
            if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
                plan.skips.push({ path: root.path, reason: 'root is not a real directory' });
                continue;
            }
            rootDev = options.rootDev ?? rootStats.dev;
            realRoot = realpathSync(root.path);
            names = readdirSync(realRoot);
        } catch (error) {
            plan.skips.push({ path: root.path, reason: `root unavailable: ${describeError(error)}` });
            continue;
        }
        for (const name of names.filter((candidate) => root.matches(candidate))) {
            const outcome = planEntry(join(realRoot, name), root, { ...options, rootDev });
            if (isDeletion(outcome)) {
                plan.deletions.push(outcome);
            } else {
                plan.skips.push(outcome);
            }
        }
    }
    return plan;
}

function recheck(deletion: PlannedDeletion, now: number, uid: number): string | undefined {
    const stats = lstatSync(deletion.path);
    if (stats.isSymbolicLink() || stats.isDirectory() !== deletion.isDirectory) {
        return 'type changed since planning';
    }
    if (stats.dev !== deletion.dev) {
        return 'filesystem changed since planning';
    }
    if (stats.uid !== uid) {
        return 'owner changed since planning';
    }
    if (now - stats.mtimeMs <= STALE_AFTER_MS) {
        return 'modified since planning';
    }
    return undefined;
}

/** Deletes each planned entry after re-checking it; a failure is reported and the next entry still runs. */
export function applyScratchCleanup(plan: ScratchPlan, options: { now: number; uid: number }): ApplyResult {
    const result: ApplyResult = { deleted: [], freedBytes: 0, failures: [] };
    for (const deletion of plan.deletions) {
        try {
            const problem = recheck(deletion, options.now, options.uid);
            if (problem !== undefined) {
                result.failures.push({ path: deletion.path, reason: problem });
                continue;
            }
            rmSync(deletion.path, { recursive: true, force: false });
            result.deleted.push(deletion);
            result.freedBytes += deletion.bytes;
        } catch (error) {
            result.failures.push({ path: deletion.path, reason: describeError(error) });
        }
    }
    return result;
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    let value = bytes / 1024;
    for (const label of ['KiB', 'MiB', 'GiB'] as const) {
        if (value < 1024) {
            return `${value.toFixed(1)} ${label}`;
        }
        value /= 1024;
    }
    return `${value.toFixed(1)} TiB`;
}

export type CleanScratchEnvironment = {
    roots: readonly ScratchRoot[];
    now: number;
    uid: number;
    readCensus: () => OpenPathCensus;
    write: (text: string) => void;
};

/** Runs the CLI contract and returns the exit code. */
export function runCleanScratch(argv: readonly string[], env: CleanScratchEnvironment): number {
    const args = parseCleanScratchArgs(argv);
    if (args.kind === 'usage') {
        env.write(USAGE);
        return 2;
    }
    const census = env.readCensus();
    if (!census.ok) {
        env.write(`Open-handle census failed, so nothing is deletable: ${census.reason}\n`);
        return args.kind === 'apply' ? 1 : 0;
    }
    const plan = planScratchCleanup({ roots: env.roots, now: env.now, uid: env.uid, openPaths: census.paths });
    const verb = args.kind === 'apply' ? 'delete' : 'would delete';
    for (const deletion of plan.deletions) {
        env.write(`${verb}: ${deletion.path} (${formatBytes(deletion.bytes)})\n`);
    }
    for (const skip of plan.skips) {
        env.write(`skip: ${skip.path} (${skip.reason})\n`);
    }
    if (args.kind === 'dryRun') {
        const total = plan.deletions.reduce((sum, deletion) => sum + deletion.bytes, 0);
        env.write(
            `Dry run: ${plan.deletions.length} would be deleted (${formatBytes(total)}), ${plan.skips.length} skipped. Pass --apply to delete.\n`
        );
        return 0;
    }
    const result = applyScratchCleanup(plan, { now: env.now, uid: env.uid });
    for (const failure of result.failures) {
        env.write(`failed: ${failure.path} (${failure.reason})\n`);
    }
    env.write(
        `Deleted ${result.deleted.length}, freed ${formatBytes(result.freedBytes)}, ${result.failures.length} failed, ${plan.skips.length} skipped.\n`
    );
    return result.failures.length > 0 ? 1 : 0;
}

if (import.meta.main) {
    process.exitCode = runCleanScratch(process.argv.slice(2), {
        roots: defaultScratchRoots(homedir()),
        now: Date.now(),
        uid: process.getuid?.() ?? -1,
        readCensus: () => readOpenPathCensus(),
        write: (text) => process.stdout.write(text),
    });
}
