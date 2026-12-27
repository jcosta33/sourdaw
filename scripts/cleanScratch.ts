import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { Stats } from 'node:fs';

/**
 * Removes stale agent scratch from a fixed set of roots. The roots, name rules and age
 * threshold are constants: the CLI accepts no path or tuning argument, so the deny rules
 * in `.claude/settings.json` stay unchanged while agents still have one trusted way to
 * clear scratch. See docs/agent-artifacts.md.
 */

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const LSOF_MAX_BUFFER = 512 * 1024 * 1024;
const LSOF_TIMEOUT_MS = 60_000;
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

type LstatFunction = (path: string) => Stats;

type TreeScan = { newestChangeMs: number; hasGit: boolean; bytes: number; crossesFilesystem: boolean };

/**
 * Content extracted or copied with preserved timestamps (`unzip`, `tar x`, `cp -p`) carries an
 * old mtime. Status-change and creation time cannot be set backwards by ordinary tools, so the
 * newest of the three is when the node really last changed.
 */
function newestChangeMs(stats: Stats): number {
    return Math.max(stats.mtimeMs, stats.ctimeMs, stats.birthtimeMs);
}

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
    const lower = path.toLowerCase();
    for (const alias of ['/tmp', '/var', '/etc']) {
        if (lower === alias || lower.startsWith(`${alias}/`)) {
            return `/private${alias}${path.slice(alias.length)}`;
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

/** Fails closed: only a clean exit 0 with field output is a census. A partial census could hide an open handle. */
export function interpretLsofResult(
    result: { error?: Error; signal: NodeJS.Signals | null; status: number | null; stdout: string },
    platform: NodeJS.Platform
): OpenPathCensus {
    if (result.error !== undefined) {
        return { ok: false, reason: `lsof could not run: ${result.error.message}` };
    }
    if (result.signal !== null) {
        return { ok: false, reason: `lsof was stopped by ${result.signal}` };
    }
    if (result.status !== 0) {
        return { ok: false, reason: `lsof exited ${String(result.status)}` };
    }
    const paths = parseLsofPaths(result.stdout);
    if (paths === undefined) {
        return { ok: false, reason: 'lsof output was not in field format' };
    }
    return { ok: true, paths: paths.map((path) => normalizeOpenPath(path, platform)) };
}

export function readOpenPathCensus(platform: NodeJS.Platform = process.platform): OpenPathCensus {
    const result = spawnSync('lsof', ['-n', '-P', '-w', '-F', 'n'], {
        encoding: 'utf8',
        maxBuffer: LSOF_MAX_BUFFER,
        timeout: LSOF_TIMEOUT_MS,
        killSignal: 'SIGKILL',
    });
    return interpretLsofResult(result, platform);
}

/**
 * The default APFS volume is case-insensitive, so lsof may report an open handle under a different
 * letter case than the entry's on-disk name. Matching more paths only skips more entries.
 */
function isInUse(entryPath: string, openPaths: readonly string[], caseInsensitive: boolean): boolean {
    const entry = caseInsensitive ? entryPath.toLowerCase() : entryPath;
    return openPaths.some((openPath) => {
        const open = caseInsensitive ? openPath.toLowerCase() : openPath;
        return open === entry || open.startsWith(`${entry}/`);
    });
}

/**
 * Walks with lstat only, so a symlink is measured and never followed. Any error propagates.
 * A node on another device is a mount point; the walk stops there so a mounted volume is
 * never read, and the caller refuses the whole entry.
 */
function scanTree(path: string, stats: Stats, rootDev: number, lstat: LstatFunction): TreeScan {
    const scan: TreeScan = {
        newestChangeMs: newestChangeMs(stats),
        hasGit: false,
        bytes: stats.size,
        crossesFilesystem: stats.dev !== rootDev,
    };
    if (scan.crossesFilesystem || !stats.isDirectory()) {
        return scan;
    }
    for (const name of readdirSync(path)) {
        // The default APFS volume is case-insensitive, so `.GIT` is a checkout too.
        if (name.toLowerCase() === '.git') {
            scan.hasGit = true;
        }
        const child = join(path, name);
        const childScan = scanTree(child, lstat(child), rootDev, lstat);
        scan.newestChangeMs = Math.max(scan.newestChangeMs, childScan.newestChangeMs);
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
    context: {
        now: number;
        uid: number;
        openPaths: readonly string[];
        caseInsensitive: boolean;
        rootDev: number;
        lstat: LstatFunction;
    }
): PlannedDeletion | ScratchSkip {
    const skip = (reason: string): ScratchSkip => ({ path: entryPath, reason });
    let stats: Stats;
    try {
        stats = context.lstat(entryPath);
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
        scan = scanTree(entryPath, stats, context.rootDev, context.lstat);
    } catch (error) {
        return skip(`cannot scan tree: ${describeError(error)}`);
    }
    if (scan.crossesFilesystem) {
        return skip('crosses a filesystem boundary');
    }
    if (scan.hasGit) {
        return skip('contains a git checkout');
    }
    if (context.now - scan.newestChangeMs <= STALE_AFTER_MS) {
        return skip('modified within the last 24 hours');
    }
    if (isInUse(entryPath, context.openPaths, context.caseInsensitive)) {
        return skip('open handle');
    }
    return { path: entryPath, isDirectory, bytes: scan.bytes, mtimeMs: stats.mtimeMs, dev: stats.dev };
}

function isDeletion(outcome: PlannedDeletion | ScratchSkip): outcome is PlannedDeletion {
    return 'bytes' in outcome;
}

function isPrintableAscii(name: string): boolean {
    for (let index = 0; index < name.length; index += 1) {
        const code = name.charCodeAt(index);
        if (code < 0x20 || code > 0x7e) {
            return false;
        }
    }
    return true;
}

/**
 * `roots[].path` is resolved here; the planner never recurses into a root for candidates.
 * `lstat` exists so a spec can stand in for a mount point or a timestamp; the CLI never passes it.
 */
export function planScratchCleanup(options: {
    roots: readonly ScratchRoot[];
    now: number;
    uid: number;
    openPaths: readonly string[];
    caseInsensitivePaths?: boolean;
    lstat?: LstatFunction;
}): ScratchPlan {
    const lstat = options.lstat ?? lstatSync;
    const plan: ScratchPlan = { deletions: [], skips: [] };
    for (const root of options.roots) {
        let realRoot: string;
        let names: string[];
        let rootDev: number;
        try {
            const rootStats = lstat(root.path);
            if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
                plan.skips.push({ path: root.path, reason: 'root is not a real directory' });
                continue;
            }
            realRoot = realpathSync(root.path);
            // A symlinked parent (for example ~/.cache) would redirect the whole root elsewhere.
            if (realRoot !== root.path) {
                plan.skips.push({ path: root.path, reason: 'root path passes through a symlink' });
                continue;
            }
            rootDev = rootStats.dev;
            names = readdirSync(realRoot);
        } catch (error) {
            plan.skips.push({ path: root.path, reason: `root unavailable: ${describeError(error)}` });
            continue;
        }
        for (const name of names.filter((candidate) => root.matches(candidate))) {
            // lsof escapes non-printable and non-ASCII bytes, so an open handle on such a name would
            // never match. Nested names need no check: an escaped nested path still starts with `entry/`.
            if (!isPrintableAscii(name)) {
                plan.skips.push({ path: join(realRoot, name), reason: 'name is not printable ASCII' });
                continue;
            }
            const outcome = planEntry(join(realRoot, name), root, {
                now: options.now,
                uid: options.uid,
                openPaths: options.openPaths,
                caseInsensitive: options.caseInsensitivePaths ?? false,
                rootDev,
                lstat,
            });
            if (isDeletion(outcome)) {
                plan.deletions.push(outcome);
            } else {
                plan.skips.push(outcome);
            }
        }
    }
    return plan;
}

function recheck(
    deletion: PlannedDeletion,
    roots: readonly ScratchRoot[],
    context: {
        now: number;
        uid: number;
        caseInsensitivePaths: boolean;
        lstat: LstatFunction;
        readCensus: () => OpenPathCensus;
    }
): string | undefined {
    // A plan is data: only a normalized entry directly under a fixed root, with a name that root accepts, may go.
    const parent = dirname(deletion.path);
    const name = basename(deletion.path);
    const eligible =
        join(parent, name) === deletion.path && roots.some((root) => root.path === parent && root.matches(name));
    if (!eligible || !isPrintableAscii(name)) {
        return 'not an eligible scratch entry';
    }
    // A parent swapped for a symlink after planning would redirect the removal elsewhere.
    if (realpathSync(parent) !== parent) {
        return 'root path changed since planning';
    }
    const stats = context.lstat(deletion.path);
    if (stats.isSymbolicLink() || stats.isDirectory() !== deletion.isDirectory) {
        return 'type changed since planning';
    }
    if (stats.dev !== deletion.dev) {
        return 'filesystem changed since planning';
    }
    if (stats.uid !== context.uid) {
        return 'owner changed since planning';
    }
    // The whole tree is rescanned: content may have appeared anywhere below the entry since planning.
    let scan: TreeScan;
    try {
        scan = scanTree(deletion.path, stats, deletion.dev, context.lstat);
    } catch (error) {
        return `cannot rescan tree: ${describeError(error)}`;
    }
    if (scan.crossesFilesystem) {
        return 'filesystem changed since planning';
    }
    if (scan.hasGit) {
        return 'git checkout appeared since planning';
    }
    if (context.now - scan.newestChangeMs <= STALE_AFTER_MS) {
        return 'modified since planning';
    }
    const census = context.readCensus();
    if (!census.ok) {
        return `open-handle census failed: ${census.reason}`;
    }
    if (isInUse(deletion.path, census.paths, context.caseInsensitivePaths)) {
        return 'open handle appeared since planning';
    }
    return undefined;
}

/** Deletes each planned entry after re-checking it; a failure is reported and the next entry still runs. */
export function applyScratchCleanup(
    plan: ScratchPlan,
    options: {
        roots: readonly ScratchRoot[];
        now: number;
        uid: number;
        caseInsensitivePaths?: boolean;
        lstat?: LstatFunction;
        readCensus?: () => OpenPathCensus;
        remove?: (path: string) => void;
    }
): ApplyResult {
    const context = {
        now: options.now,
        uid: options.uid,
        caseInsensitivePaths: options.caseInsensitivePaths ?? false,
        lstat: options.lstat ?? lstatSync,
        readCensus: options.readCensus ?? (() => readOpenPathCensus()),
    };
    const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: false }));
    const result: ApplyResult = { deleted: [], freedBytes: 0, failures: [] };
    for (const deletion of plan.deletions) {
        try {
            const problem = recheck(deletion, options.roots, context);
            if (problem !== undefined) {
                result.failures.push({ path: deletion.path, reason: problem });
                continue;
            }
            remove(deletion.path);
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
    caseInsensitivePaths: boolean;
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
    const plan = planScratchCleanup({
        roots: env.roots,
        now: env.now,
        uid: env.uid,
        openPaths: census.paths,
        caseInsensitivePaths: env.caseInsensitivePaths,
    });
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
    const result = applyScratchCleanup(plan, {
        roots: env.roots,
        now: env.now,
        uid: env.uid,
        caseInsensitivePaths: env.caseInsensitivePaths,
        readCensus: env.readCensus,
    });
    for (const failure of result.failures) {
        env.write(`failed: ${failure.path} (${failure.reason})\n`);
    }
    env.write(
        `Deleted ${result.deleted.length}, freed ${formatBytes(result.freedBytes)}, ${result.failures.length} failed, ${plan.skips.length} skipped.\n`
    );
    return result.failures.length > 0 ? 1 : 0;
}

if (import.meta.main) {
    // The account database, not $HOME, names the home directory: an environment override must not move the roots.
    process.exitCode = runCleanScratch(process.argv.slice(2), {
        roots: defaultScratchRoots(userInfo().homedir),
        now: Date.now(),
        uid: process.getuid?.() ?? -1,
        caseInsensitivePaths: process.platform === 'darwin',
        readCensus: () => readOpenPathCensus(),
        write: (text) => process.stdout.write(text),
    });
}
