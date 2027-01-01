import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    lstatSync,
    lutimesSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    applyScratchCleanup,
    defaultScratchRoots,
    interpretLsofResult,
    normalizeOpenPath,
    parseCleanScratchArgs,
    parseLsofPaths,
    planScratchCleanup,
    runCleanScratch,
} from '../cleanScratch.ts';

import type { OpenPathCensus, ScratchRoot } from '../cleanScratch.ts';
import type { Stats } from 'node:fs';

const HOUR = 60 * 60 * 1000;
// Staleness uses the newest of mtime, ctime and birthtime, and ctime cannot be backdated. Fixtures
// are created for real, so "stale" cases run with a clock 30 hours ahead and "fresh" cases with the
// real clock. The clock is computed per test so a long run cannot age the fixtures differently.
// The CLI resolves home through os.userInfo; that is not unit tested.
const UID = process.getuid?.() ?? -1;
const repositoryRoot = join(import.meta.dirname, '..', '..');

let clock = 0;

beforeEach(() => {
    clock = Date.now() + 30 * HOUR;
});

function staleNow(): number {
    return clock;
}

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'clean-scratch-spec-')));
    tempDirs.push(dir);
    return dir;
}

/** Sets a node's mtime to one hour before the stale clock, so that node reads as recently modified. */
function markFresh(path: string): void {
    const when = new Date(staleNow() - HOUR);
    lutimesSync(path, when, when);
}

type StatOverride = { dev?: number; mtimeMs?: number; ctimeMs?: number; birthtimeMs?: number };

/** Wraps the real lstat and overrides chosen fields for chosen paths, keeping every method intact. */
function stubLstat(overrides: ReadonlyMap<string, StatOverride>): (path: string) => Stats {
    return (path) => {
        const real = lstatSync(path);
        const override = overrides.get(path);
        if (override === undefined) {
            return real;
        }
        return new Proxy(real, {
            get(target, property) {
                switch (property) {
                    case 'dev':
                        return override.dev ?? target.dev;
                    case 'mtimeMs':
                        return override.mtimeMs ?? target.mtimeMs;
                    case 'ctimeMs':
                        return override.ctimeMs ?? target.ctimeMs;
                    case 'birthtimeMs':
                        return override.birthtimeMs ?? target.birthtimeMs;
                    default:
                        return Reflect.get(target, property);
                }
            },
        });
    };
}

// Reuses a default root's name rule and directory policy at a test path.
function defaultRootAt(index: number, dir: string): ScratchRoot {
    const root = defaultScratchRoots('/unused')[index];
    if (root === undefined) {
        throw new Error(`no default scratch root at index ${index}`);
    }
    return { matches: root.matches, allowsDirectories: root.allowsDirectories, path: dir };
}

function tmpRoot(dir: string): ScratchRoot {
    return defaultRootAt(0, dir);
}

function ghRoot(dir: string): ScratchRoot {
    return defaultRootAt(1, dir);
}

function plan(roots: ScratchRoot[], openPaths: string[] = [], now = staleNow()) {
    return planScratchCleanup({ roots, now, uid: UID, openPaths });
}

function plannedNames(roots: ScratchRoot[], openPaths: string[] = []): string[] {
    return plan(roots, openPaths)
        .deletions.map((deletion) => deletion.path)
        .sort();
}

function makeDir(path: string, files: string[] = ['f.txt']): string {
    mkdirSync(path, { recursive: true });
    for (const file of files) {
        writeFileSync(join(path, file), 'data');
    }
    return path;
}

function makeFile(path: string): string {
    writeFileSync(path, 'data');
    return path;
}

const emptyCensus = (): OpenPathCensus => ({ ok: true, paths: [] });

describe('planScratchCleanup eligibility', () => {
    it('plans a stale matching directory and file, and apply removes both', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const file = makeFile(join(root, 'lanes-old.log'));

        const result = plan([tmpRoot(root)]);
        expect(result.deletions.map((deletion) => deletion.path).sort()).toEqual([file, dir].sort());
        expect(result.deletions.find((deletion) => deletion.path === dir)?.bytes).toBeGreaterThan(0);

        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: emptyCensus,
        });
        expect(applied.failures).toEqual([]);
        expect(applied.deleted).toHaveLength(2);
        expect(existsSync(dir)).toBe(false);
        expect(existsSync(file)).toBe(false);
    });

    it('keeps a fresh entry', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-new'));
        const result = plan([tmpRoot(root)], [], Date.now());
        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual(['modified within the last 24 hours']);
        expect(existsSync(dir)).toBe(true);
    });

    it('keeps a file with a backdated mtime that was just created, because ctime and birthtime are fresh', () => {
        const root = tempDir();
        const file = makeFile(join(root, 'lanes-extracted.log'));
        const backdated = new Date(Date.now() - 30 * HOUR);
        lutimesSync(file, backdated, backdated);

        const result = plan([tmpRoot(root)], [], Date.now());
        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual(['modified within the last 24 hours']);
        expect(existsSync(file)).toBe(true);
    });

    it('keeps a node whose mtime and birthtime are stale but whose ctime is fresh', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-ctime'));
        const lstat = stubLstat(
            new Map([
                [
                    dir,
                    {
                        mtimeMs: staleNow() - 30 * HOUR,
                        birthtimeMs: staleNow() - 30 * HOUR,
                        ctimeMs: staleNow() - HOUR,
                    },
                ],
            ])
        );

        const result = planScratchCleanup({ roots: [tmpRoot(root)], now: staleNow(), uid: UID, openPaths: [], lstat });
        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual(['modified within the last 24 hours']);
    });

    it('keeps a node whose mtime and ctime are stale but whose birthtime is fresh', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-birth'));
        const lstat = stubLstat(
            new Map([
                [
                    dir,
                    {
                        mtimeMs: staleNow() - 30 * HOUR,
                        ctimeMs: staleNow() - 30 * HOUR,
                        birthtimeMs: staleNow() - HOUR,
                    },
                ],
            ])
        );

        const result = planScratchCleanup({ roots: [tmpRoot(root)], now: staleNow(), uid: UID, openPaths: [], lstat });
        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual(['modified within the last 24 hours']);
    });

    it('keeps a stale directory that holds one fresh nested file', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-mixed'), ['old.txt', 'nested.txt']);
        // Everything else reads as 30 hours old; only the nested file reads as recently modified.
        markFresh(join(dir, 'nested.txt'));
        const result = plan([tmpRoot(root)]);
        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual(['modified within the last 24 hours']);
    });

    it('ignores names outside the root rules', () => {
        const root = tempDir();
        makeDir(join(root, 'other-x'));
        makeDir(join(root, 'sourdawx'));
        const gh = tempDir();
        makeFile(join(gh, 'run-log-1.zip'));
        makeFile(join(gh, 'run-log-1-2.zip.part'));
        makeDir(join(gh, 'run-log-1-2.zip'));

        expect(plannedNames([tmpRoot(root)])).toEqual([]);
        const ghPlan = plan([ghRoot(gh)]);
        expect(ghPlan.deletions).toEqual([]);
        // The matching-named directory is reported, not silently dropped.
        expect(ghPlan.skips.map((skip) => skip.reason)).toEqual(['not an eligible file type']);
    });

    it.each([
        ['tmp', 'x-sourdaw-y', false],
        ['tmp', 'lanes', false],
        ['tmp', 'lanes-x', true],
        ['gh', 'run-log-1-2azip', false],
        ['gh', 'xrun-log-1-2.zip', false],
        ['gh', 'run-log--2.zip', false],
        ['gh', 'RUN-LOG-1-2.zip', false],
        ['gh', 'run-log-12-34.zip', true],
    ])('under the %s root, %s is planned: %s', (kind, name, planned) => {
        const root = tempDir();
        const entry = kind === 'tmp' ? makeDir(join(root, name)) : makeFile(join(root, name));
        const roots = [kind === 'tmp' ? tmpRoot(root) : ghRoot(root)];
        expect(plannedNames(roots)).toEqual(planned ? [entry] : []);
    });

    it('plans a gh run log file with the exact name shape', () => {
        const gh = tempDir();
        const log = makeFile(join(gh, 'run-log-12-345.zip'));
        expect(plannedNames([ghRoot(gh)])).toEqual([log]);
    });

    it('keeps a directory with a .git file or a nested .git directory', () => {
        const root = tempDir();
        const withFile = makeDir(join(root, 'sourdaw-gitfile'));
        writeFileSync(join(withFile, '.git'), 'gitdir: elsewhere');
        const withDir = makeDir(join(root, 'sourdaw-gitdir', 'deep', 'clone'));
        mkdirSync(join(withDir, '.git'));

        const result = plan([tmpRoot(root)]);
        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual(['contains a git checkout', 'contains a git checkout']);
    });

    it('keeps a directory holding a .GIT directory in any letter case', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-upper-git'));
        mkdirSync(join(dir, '.GIT'));

        const result = plan([tmpRoot(root)]);
        expect(result.deletions).toEqual([]);
        expect(result.skips).toEqual([{ path: dir, reason: 'contains a git checkout' }]);
    });

    it('keeps a symlink entry and leaves its target alone', () => {
        const root = tempDir();
        const outside = tempDir();
        const target = makeDir(join(outside, 'target'));
        const link = join(root, 'sourdaw-link');
        symlinkSync(target, link);

        const result = plan([tmpRoot(root)]);
        expect(result.deletions).toEqual([]);
        expect(result.skips).toEqual([{ path: link, reason: 'symlink' }]);
        expect(existsSync(join(target, 'f.txt'))).toBe(true);
    });

    it('deletes a stale directory containing symlinks without touching their targets', () => {
        const root = tempDir();
        const outside = tempDir();
        const outsideFile = makeFile(join(outside, 'precious.txt'));
        const outsideDir = makeDir(join(outside, 'precious-dir'));
        markFresh(outsideFile);
        markFresh(outsideDir);
        const dir = makeDir(join(root, 'sourdaw-links'));
        symlinkSync(outsideFile, join(dir, 'file-link'));
        symlinkSync(outsideDir, join(dir, 'dir-link'));

        const result = plan([tmpRoot(root)]);
        // A walk that followed dir-link would see the fresh outside directory and keep the entry.
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([dir]);

        applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: emptyCensus,
        });
        expect(existsSync(dir)).toBe(false);
        expect(existsSync(outsideFile)).toBe(true);
        expect(existsSync(join(outsideDir, 'f.txt'))).toBe(true);
    });

    it('keeps an entry with an open path equal to it or beneath it', () => {
        const root = tempDir();
        const equal = makeDir(join(root, 'sourdaw-equal'));
        const nested = makeDir(join(root, 'sourdaw-nested'));
        const free = makeDir(join(root, 'sourdaw-free'));

        const result = plan([tmpRoot(root)], [equal, join(nested, 'f.txt')]);
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([free]);
        expect(result.skips.map((skip) => skip.reason)).toEqual(['open handle', 'open handle']);
    });

    it('matches open paths case-insensitively only when asked to', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-mixed'));
        const openPaths = [join(root, 'SOURDAW-MIXED', 'f.txt')];
        const planWith = (caseInsensitivePaths: boolean) =>
            planScratchCleanup({ roots: [tmpRoot(root)], now: staleNow(), uid: UID, openPaths, caseInsensitivePaths });

        const insensitive = planWith(true);
        expect(insensitive.deletions).toEqual([]);
        expect(insensitive.skips).toEqual([{ path: dir, reason: 'open handle' }]);
        expect(planWith(false).deletions.map((deletion) => deletion.path)).toEqual([dir]);
    });

    it('keeps an entry at 23 hours and plans it at 25 hours', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-boundary'));

        const young = plan([tmpRoot(root)], [], Date.now() + 23 * HOUR);
        expect(young.deletions).toEqual([]);
        expect(young.skips.map((skip) => skip.reason)).toEqual(['modified within the last 24 hours']);

        const old = plan([tmpRoot(root)], [], Date.now() + 25 * HOUR);
        expect(old.deletions.map((deletion) => deletion.path)).toEqual([dir]);
    });

    it('keeps an entry changed exactly 24 hours ago and plans it 1 ms later', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-exact-24h'));
        const file = join(dir, 'f.txt');
        const changedAt = staleNow() - 24 * HOUR;
        const lstat = stubLstat(
            new Map([
                [dir, { mtimeMs: changedAt, ctimeMs: changedAt, birthtimeMs: changedAt }],
                [file, { mtimeMs: changedAt, ctimeMs: changedAt, birthtimeMs: changedAt }],
            ])
        );

        const atBoundary = planScratchCleanup({
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            openPaths: [],
            lstat,
        });
        expect(atBoundary.deletions).toEqual([]);
        expect(atBoundary.skips).toEqual([{ path: dir, reason: 'modified within the last 24 hours' }]);

        const pastBoundary = planScratchCleanup({
            roots: [tmpRoot(root)],
            now: staleNow() + 1,
            uid: UID,
            openPaths: [],
            lstat,
        });
        expect(pastBoundary.deletions.map((deletion) => deletion.path)).toEqual([dir]);
    });

    it.each([
        ['sourdaw-a b', true],
        ['sourdaw-a~b', true],
        ['sourdaw-a\u007Fb', false],
    ])('name %j is planned: %s, with printable ASCII bounded by space and tilde', (name, planned) => {
        const root = tempDir();
        const dir = makeDir(join(root, name));

        const result = plan([tmpRoot(root)]);
        expect(result.deletions.map((deletion) => deletion.path)).toEqual(planned ? [dir] : []);
        expect(result.skips).toEqual(planned ? [] : [{ path: dir, reason: 'name is not printable ASCII' }]);
    });

    it('does not let an open path that only shares a name prefix block an entry', () => {
        const root = tempDir();
        const shorter = makeDir(join(root, 'sourdaw-a'));
        makeDir(join(root, 'sourdaw-ab'));

        const result = plan([tmpRoot(root)], [join(root, 'sourdaw-ab', 'f.txt')]);
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([shorter]);
    });

    it('skips an entry owned by another user', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-foreign'));

        const result = planScratchCleanup({
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID + 1,
            openPaths: [],
        });

        expect(result.deletions).toEqual([]);
        expect(result.skips).toEqual([{ path: dir, reason: 'not owned by the current user' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('skips an entry whose name contains a control character', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-a\nb'));
        const fine = makeDir(join(root, 'sourdaw-fine'));

        const result = plan([tmpRoot(root)]);
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([fine]);
        expect(result.skips).toEqual([{ path: dir, reason: 'name is not printable ASCII' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('skips an entry whose name is not ASCII, because lsof would escape it', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-\u00E9'));
        const fine = makeDir(join(root, 'sourdaw-fine'));

        const result = plan([tmpRoot(root)]);
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([fine]);
        expect(result.skips).toEqual([{ path: dir, reason: 'name is not printable ASCII' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('skips a root that is a symlink and leaves its target untouched', () => {
        const real = tempDir();
        const entry = makeDir(join(real, 'sourdaw-old'));
        const linkRoot = join(tempDir(), 'root-link');
        symlinkSync(real, linkRoot);

        const result = plan([tmpRoot(linkRoot)]);
        expect(result.deletions).toEqual([]);
        expect(result.skips).toEqual([{ path: linkRoot, reason: 'root is not a real directory' }]);
        expect(existsSync(entry)).toBe(true);
    });

    it('skips a root whose parent directory is a symlink and leaves its target untouched', () => {
        const real = tempDir();
        mkdirSync(join(real, 'gh'));
        const entry = makeFile(join(real, 'gh', 'run-log-1-2.zip'));
        const linkedParent = join(tempDir(), 'cache-link');
        symlinkSync(real, linkedParent);
        const root = join(linkedParent, 'gh');

        const result = plan([ghRoot(root)]);
        expect(result.deletions).toEqual([]);
        expect(result.skips).toEqual([{ path: root, reason: 'root path passes through a symlink' }]);
        expect(existsSync(entry)).toBe(true);
    });

    it('keeps entries whose device differs from the root, standing in for a mount point', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-mounted'));
        const file = makeFile(join(root, 'lanes-mounted.log'));
        const otherDev = lstatSync(root).dev + 1;
        const lstat = stubLstat(
            new Map([
                [dir, { dev: otherDev }],
                [file, { dev: otherDev }],
            ])
        );

        const result = planScratchCleanup({ roots: [tmpRoot(root)], now: staleNow(), uid: UID, openPaths: [], lstat });

        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual([
            'crosses a filesystem boundary',
            'crosses a filesystem boundary',
        ]);
        expect(existsSync(dir)).toBe(true);
        expect(existsSync(file)).toBe(true);
    });

    it('keeps an entry whose nested child is on a different device, standing in for a mount point', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-nested-mount'));
        const child = join(dir, 'f.txt');
        const lstat = stubLstat(new Map([[child, { dev: lstatSync(root).dev + 1 }]]));

        const result = planScratchCleanup({ roots: [tmpRoot(root)], now: staleNow(), uid: UID, openPaths: [], lstat });

        expect(result.deletions).toEqual([]);
        expect(result.skips).toEqual([{ path: dir, reason: 'crosses a filesystem boundary' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('plans the same entries when every device matches', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-same-device'));
        const result = planScratchCleanup({
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            openPaths: [],
            lstat: stubLstat(new Map()),
        });
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([dir]);
        expect(result.deletions[0]?.dev).toBe(lstatSync(dir).dev);
    });

    it('reports a missing root and continues', () => {
        const present = tempDir();
        const entry = makeDir(join(present, 'sourdaw-old'));
        const missing = join(tempDir(), 'absent');

        const result = plan([tmpRoot(missing), tmpRoot(present)]);
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([entry]);
        expect(result.skips).toHaveLength(1);
        expect(result.skips[0]?.path).toBe(missing);
    });
});

describe('applyScratchCleanup', () => {
    it('refuses to delete an entry that became fresh after planning and continues with the rest', () => {
        const root = tempDir();
        const touched = makeDir(join(root, 'sourdaw-touched'));
        const other = makeDir(join(root, 'sourdaw-other'));
        const planned = plan([tmpRoot(root)]).deletions;
        const touchedDeletion = planned.find((deletion) => deletion.path === touched);
        const otherDeletion = planned.find((deletion) => deletion.path === other);
        if (touchedDeletion === undefined || otherDeletion === undefined) {
            throw new Error('expected both entries to be planned');
        }

        markFresh(touched);
        // The failing entry comes first, so the run must carry on past it.
        const applied = applyScratchCleanup(
            { deletions: [touchedDeletion, otherDeletion], skips: [] },
            { roots: [tmpRoot(root)], now: staleNow(), uid: UID, readCensus: emptyCensus }
        );

        expect(applied.failures).toEqual([{ path: touched, reason: 'modified since planning' }]);
        expect(applied.deleted.map((deletion) => deletion.path)).toEqual([other]);
        expect(existsSync(touched)).toBe(true);
        expect(existsSync(other)).toBe(false);
    });

    it('refuses an entry when a fresh file was written deep in its tree after planning', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-deep'));
        mkdirSync(join(dir, 'a', 'b'), { recursive: true });
        const result = plan([tmpRoot(root)]);
        expect(result.deletions.map((deletion) => deletion.path)).toEqual([dir]);

        markFresh(makeFile(join(dir, 'a', 'b', 'late.txt')));
        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: emptyCensus,
        });

        expect(applied.failures).toEqual([{ path: dir, reason: 'modified since planning' }]);
        expect(existsSync(join(dir, 'a', 'b', 'late.txt'))).toBe(true);
    });

    it('refuses an entry when a .git appeared inside it after planning', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-late-git'));
        mkdirSync(join(dir, 'sub'));
        const result = plan([tmpRoot(root)]);

        mkdirSync(join(dir, 'sub', '.git'));
        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: emptyCensus,
        });

        expect(applied.failures).toEqual([{ path: dir, reason: 'git checkout appeared since planning' }]);
        expect(existsSync(join(dir, 'sub', '.git'))).toBe(true);
    });

    it('refuses an entry swapped for a symlink after planning', () => {
        const root = tempDir();
        const outside = tempDir();
        const target = makeDir(join(outside, 'target'));
        const swapped = makeDir(join(root, 'sourdaw-swap'));
        const result = plan([tmpRoot(root)]);

        rmSync(swapped, { recursive: true });
        symlinkSync(target, swapped);
        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: emptyCensus,
        });

        expect(applied.failures).toEqual([{ path: swapped, reason: 'type changed since planning' }]);
        expect(existsSync(join(target, 'f.txt'))).toBe(true);
    });

    it('refuses an entry when its parent root became a symlink after planning', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-parent-swap'));
        const result = plan([tmpRoot(root)]);

        // Move the real root aside and leave a symlink to it under the planned name.
        const moved = `${root}-moved`;
        tempDirs.push(moved);
        renameSync(root, moved);
        symlinkSync(moved, root);
        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: emptyCensus,
        });

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toEqual([{ path: dir, reason: 'root path changed since planning' }]);
        expect(existsSync(join(moved, 'sourdaw-parent-swap', 'f.txt'))).toBe(true);
    });

    it('refuses an entry whose device differs from the one planned', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-remounted'));
        const result = plan([tmpRoot(root)]);
        const [planned] = result.deletions;
        if (planned === undefined) {
            throw new Error('expected one planned deletion');
        }

        const applied = applyScratchCleanup(
            { deletions: [{ ...planned, dev: planned.dev + 1 }], skips: [] },
            { roots: [tmpRoot(root)], now: staleNow(), uid: UID, readCensus: emptyCensus }
        );

        expect(applied.failures).toEqual([{ path: dir, reason: 'filesystem changed since planning' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('refuses an entry when a nested child moved to another device after planning', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-late-mount'));
        const result = plan([tmpRoot(root)]);
        const lstat = stubLstat(new Map([[join(dir, 'f.txt'), { dev: lstatSync(root).dev + 1 }]]));

        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            lstat,
            readCensus: emptyCensus,
        });

        expect(applied.failures).toEqual([{ path: dir, reason: 'filesystem changed since planning' }]);
        expect(existsSync(join(dir, 'f.txt'))).toBe(true);
    });

    it('refuses an entry whose owner differs from the current user', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-reowned'));
        const result = plan([tmpRoot(root)]);

        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID + 1,
            readCensus: emptyCensus,
        });

        expect(applied.failures).toEqual([{ path: dir, reason: 'owner changed since planning' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('refuses a forged plan entry outside every root and leaves it alone', () => {
        const root = tempDir();
        const stray = makeDir(join(tempDir(), 'sourdaw-stray'));
        const forged = {
            path: stray,
            isDirectory: true,
            bytes: 4,
            mtimeMs: lstatSync(stray).mtimeMs,
            dev: lstatSync(stray).dev,
        };

        const applied = applyScratchCleanup(
            { deletions: [forged], skips: [] },
            { roots: [tmpRoot(root)], now: staleNow(), uid: UID, readCensus: emptyCensus }
        );

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toEqual([{ path: stray, reason: 'not an eligible scratch entry' }]);
        expect(existsSync(join(stray, 'f.txt'))).toBe(true);
    });

    it('refuses a forged plan entry under a root whose name rule rejects it', () => {
        const root = tempDir();
        const other = makeDir(join(root, 'other-x'));
        const forged = {
            path: other,
            isDirectory: true,
            bytes: 4,
            mtimeMs: lstatSync(other).mtimeMs,
            dev: lstatSync(other).dev,
        };

        const applied = applyScratchCleanup(
            { deletions: [forged], skips: [] },
            { roots: [tmpRoot(root)], now: staleNow(), uid: UID, readCensus: emptyCensus }
        );

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toEqual([{ path: other, reason: 'not an eligible scratch entry' }]);
        expect(existsSync(join(other, 'f.txt'))).toBe(true);
    });

    it('refuses a forged plan entry whose name is not printable ASCII', () => {
        const root = tempDir();
        const accented = makeDir(join(root, 'sourdaw-\u00E9'));
        const forged = {
            path: accented,
            isDirectory: true,
            bytes: 4,
            mtimeMs: lstatSync(accented).mtimeMs,
            dev: lstatSync(accented).dev,
        };

        const applied = applyScratchCleanup(
            { deletions: [forged], skips: [] },
            { roots: [tmpRoot(root)], now: staleNow(), uid: UID, readCensus: emptyCensus }
        );

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toEqual([{ path: accented, reason: 'not an eligible scratch entry' }]);
        expect(existsSync(join(accented, 'f.txt'))).toBe(true);
    });

    it.each([
        ['trailing slash', (_root: string, entry: string) => `${entry}/`],
        ['dot segment', (root: string) => `${root}/./sourdaw-old`],
        ['dot-dot segment', (root: string) => `${root}/sub/../sourdaw-old`],
        ['double slash', (root: string) => `${root}//sourdaw-old`],
    ])('refuses a non-normalized forged plan path (%s) and leaves the entry untouched', (_label, formatPath) => {
        const root = tempDir();
        const entry = makeDir(join(root, 'sourdaw-old'));
        mkdirSync(join(root, 'sub'));
        const forgedPath = formatPath(root, entry);
        const forged = {
            path: forgedPath,
            isDirectory: true,
            bytes: 4,
            mtimeMs: lstatSync(entry).mtimeMs,
            dev: lstatSync(entry).dev,
        };

        const applied = applyScratchCleanup(
            { deletions: [forged], skips: [] },
            { roots: [tmpRoot(root)], now: staleNow(), uid: UID, readCensus: emptyCensus }
        );

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toEqual([{ path: forgedPath, reason: 'not an eligible scratch entry' }]);
        expect(existsSync(join(entry, 'f.txt'))).toBe(true);
    });

    it('refuses an entry at exactly 24 hours on recheck and deletes it 1 ms later', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-apply-24h'));
        const file = join(dir, 'f.txt');
        const result = plan([tmpRoot(root)]);
        const changedAt = staleNow() - 24 * HOUR;
        const lstat = stubLstat(
            new Map([
                [dir, { mtimeMs: changedAt, ctimeMs: changedAt, birthtimeMs: changedAt }],
                [file, { mtimeMs: changedAt, ctimeMs: changedAt, birthtimeMs: changedAt }],
            ])
        );

        const atBoundary = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            lstat,
            readCensus: emptyCensus,
        });
        expect(atBoundary.deleted).toEqual([]);
        expect(atBoundary.failures).toEqual([{ path: dir, reason: 'modified since planning' }]);
        expect(existsSync(dir)).toBe(true);

        const pastBoundary = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow() + 1,
            uid: UID,
            lstat,
            readCensus: emptyCensus,
        });
        expect(pastBoundary.failures).toEqual([]);
        expect(pastBoundary.deleted.map((deletion) => deletion.path)).toEqual([dir]);
        expect(existsSync(dir)).toBe(false);
    });

    it('refuses an entry when an open handle appears at apply time and continues with the rest', () => {
        const root = tempDir();
        const busy = makeDir(join(root, 'sourdaw-busy'));
        const free = makeDir(join(root, 'sourdaw-free'));
        const planned = plan([tmpRoot(root)]).deletions;
        const busyDeletion = planned.find((deletion) => deletion.path === busy);
        const freeDeletion = planned.find((deletion) => deletion.path === free);
        if (busyDeletion === undefined || freeDeletion === undefined) {
            throw new Error('expected both entries to be planned');
        }

        const applied = applyScratchCleanup(
            { deletions: [busyDeletion, freeDeletion], skips: [] },
            {
                roots: [tmpRoot(root)],
                now: staleNow(),
                uid: UID,
                readCensus: () => ({ ok: true, paths: [join(busy, 'f.txt')] }),
            }
        );

        expect(applied.failures).toEqual([{ path: busy, reason: 'open handle appeared since planning' }]);
        expect(applied.deleted.map((deletion) => deletion.path)).toEqual([free]);
        expect(existsSync(busy)).toBe(true);
        expect(existsSync(free)).toBe(false);
    });

    it('matches apply-time open handles case-insensitively only when configured', () => {
        const root = tempDir();
        const busy = makeDir(join(root, 'sourdaw-case-busy'));
        const free = makeDir(join(root, 'sourdaw-case-free'));
        const planned = plan([tmpRoot(root)]).deletions;
        const busyDeletion = planned.find((deletion) => deletion.path === busy);
        const freeDeletion = planned.find((deletion) => deletion.path === free);
        if (busyDeletion === undefined || freeDeletion === undefined) {
            throw new Error('expected both entries to be planned');
        }

        const insensitive = applyScratchCleanup(
            { deletions: [busyDeletion, freeDeletion], skips: [] },
            {
                roots: [tmpRoot(root)],
                now: staleNow(),
                uid: UID,
                caseInsensitivePaths: true,
                readCensus: () => ({ ok: true, paths: [join(busy.toUpperCase(), 'F.TXT')] }),
            }
        );
        expect(insensitive.failures).toEqual([{ path: busy, reason: 'open handle appeared since planning' }]);
        expect(insensitive.deleted.map((deletion) => deletion.path)).toEqual([free]);
        expect(existsSync(busy)).toBe(true);
        expect(existsSync(free)).toBe(false);

        const sensitive = applyScratchCleanup(
            { deletions: [busyDeletion], skips: [] },
            {
                roots: [tmpRoot(root)],
                now: staleNow(),
                uid: UID,
                caseInsensitivePaths: false,
                readCensus: () => ({ ok: true, paths: [join(busy.toUpperCase(), 'F.TXT')] }),
            }
        );
        expect(sensitive.failures).toEqual([]);
        expect(sensitive.deleted.map((deletion) => deletion.path)).toEqual([busy]);
        expect(existsSync(busy)).toBe(false);
    });

    it('fails closed when the apply-time open-handle census fails', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-census-fail'));
        const result = plan([tmpRoot(root)]);

        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: () => ({ ok: false, reason: 'lsof exited 1' }),
        });

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toEqual([{ path: dir, reason: 'open-handle census failed: lsof exited 1' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('reports a vanished entry as a failure', () => {
        const root = tempDir();
        const gone = makeDir(join(root, 'sourdaw-gone'));
        const result = plan([tmpRoot(root)]);

        rmSync(gone, { recursive: true });
        const applied = applyScratchCleanup(result, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            readCensus: emptyCensus,
        });

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toHaveLength(1);
    });

    it('reports a removal failure from the remove seam and continues with remaining entries', () => {
        const root = tempDir();
        const blocked = makeDir(join(root, 'sourdaw-blocked'));
        const ok = makeDir(join(root, 'sourdaw-ok'));
        const planned = plan([tmpRoot(root)]).deletions;
        const blockedDeletion = planned.find((deletion) => deletion.path === blocked);
        const okDeletion = planned.find((deletion) => deletion.path === ok);
        if (blockedDeletion === undefined || okDeletion === undefined) {
            throw new Error('expected both entries to be planned');
        }

        const applied = applyScratchCleanup(
            { deletions: [blockedDeletion, okDeletion], skips: [] },
            {
                roots: [tmpRoot(root)],
                now: staleNow(),
                uid: UID,
                readCensus: emptyCensus,
                remove: (path) => {
                    if (path === blocked) {
                        const error = new Error(`EACCES: permission denied, rm '${path}'`);
                        throw error;
                    }
                    rmSync(path, { recursive: true, force: false });
                },
            }
        );

        expect(applied.failures).toEqual([{ path: blocked, reason: `EACCES: permission denied, rm '${blocked}'` }]);
        expect(applied.deleted).toEqual([okDeletion]);
        expect(applied.freedBytes).toBe(okDeletion.bytes);
        expect(existsSync(blocked)).toBe(true);
        expect(existsSync(ok)).toBe(false);
    });

    it.skipIf(process.getuid?.() === 0)('reports a real removal failure and leaves the entry in place', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-locked', 'sub'), ['file']);
        const entry = join(root, 'sourdaw-locked');
        // A read-only parent stops rmSync from unlinking the file inside it.
        chmodSync(dir, 0o500);
        try {
            const result = plan([tmpRoot(root)]);
            expect(result.deletions.map((deletion) => deletion.path)).toEqual([entry]);

            const applied = applyScratchCleanup(result, {
                roots: [tmpRoot(root)],
                now: staleNow(),
                uid: UID,
                readCensus: emptyCensus,
            });

            expect(applied.deleted).toEqual([]);
            expect(applied.failures).toHaveLength(1);
            expect(applied.failures[0]?.path).toBe(entry);
            // macOS surfaces the blocked unlink as ENOTEMPTY from the parent rmdir.
            expect(applied.failures[0]?.reason).toMatch(/EACCES|EPERM|ENOTEMPTY/);
            expect(existsSync(join(dir, 'file'))).toBe(true);
        } finally {
            chmodSync(dir, 0o700);
        }
    });
});

describe('runCleanScratch', () => {
    function run(argv: string[], root: string, census: OpenPathCensus) {
        const output: string[] = [];
        const code = runCleanScratch(argv, {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            caseInsensitivePaths: false,
            readCensus: () => census,
            write: (text) => output.push(text),
        });
        return { code, output: output.join('') };
    }

    it('lists but deletes nothing on a dry run', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const { code, output } = run([], root, { ok: true, paths: [] });
        expect(code).toBe(0);
        expect(output).toContain(`would delete: ${dir}`);
        expect(output).toContain('Dry run: 1 would be deleted');
        expect(existsSync(dir)).toBe(true);
    });

    it('deletes eligible entries and reports bytes freed with --apply', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const { code, output } = run(['--apply'], root, { ok: true, paths: [] });
        expect(code).toBe(0);
        expect(output).toContain('Deleted 1, freed');
        expect(existsSync(dir)).toBe(false);
    });

    it('deletes nothing and exits 1 under --apply when the census fails', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const { code, output } = run(['--apply'], root, { ok: false, reason: 'lsof could not run' });
        expect(code).toBe(1);
        expect(output).toContain('census failed');
        expect(existsSync(dir)).toBe(true);
    });

    it('lists nothing as deletable on a dry run when the census fails', () => {
        const root = tempDir();
        makeDir(join(root, 'sourdaw-old'));
        const { code, output } = run([], root, { ok: false, reason: 'lsof could not run' });
        expect(code).toBe(0);
        expect(output).toContain('census failed');
        expect(output).not.toContain('would delete');
    });

    it('exits 1 when the recheck refuses an entry that turned fresh after the plan was printed', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const output: string[] = [];
        const code = runCleanScratch(['--apply'], {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            caseInsensitivePaths: false,
            readCensus: () => ({ ok: true, paths: [] }),
            write: (text) => {
                output.push(text);
                // The plan is printed before deletion starts; the entry turns fresh in that window.
                if (text.startsWith('delete:')) {
                    markFresh(dir);
                }
            },
        });
        expect(code).toBe(1);
        expect(output.join('')).toContain('failed:');
        expect(existsSync(dir)).toBe(true);
    });

    it('re-runs the census at apply time and exits 1 when a handle appeared after planning', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-late-handle'));
        const output: string[] = [];
        let calls = 0;
        const code = runCleanScratch(['--apply'], {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            caseInsensitivePaths: false,
            readCensus: () => {
                calls += 1;
                return calls === 1 ? { ok: true, paths: [] } : { ok: true, paths: [join(dir, 'f.txt')] };
            },
            write: (text) => output.push(text),
        });
        expect(calls).toBe(2);
        expect(code).toBe(1);
        expect(output.join('')).toContain(`failed: ${dir} (open handle appeared since planning)`);
        expect(existsSync(dir)).toBe(true);
    });

    it('forwards caseInsensitivePaths to the apply-time census recheck', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-late-case-handle'));
        const output: string[] = [];
        let calls = 0;
        const code = runCleanScratch(['--apply'], {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            caseInsensitivePaths: true,
            readCensus: () => {
                calls += 1;
                return calls === 1 ? { ok: true, paths: [] } : { ok: true, paths: [join(dir.toUpperCase(), 'F.TXT')] };
            },
            write: (text) => output.push(text),
        });
        expect(calls).toBe(2);
        expect(code).toBe(1);
        expect(output.join('')).toContain(`failed: ${dir} (open handle appeared since planning)`);
        expect(existsSync(dir)).toBe(true);
    });

    it('passes case-insensitive matching to the planner, so an open path in another case keeps the entry', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const output: string[] = [];
        const code = runCleanScratch(['--apply'], {
            roots: [tmpRoot(root)],
            now: staleNow(),
            uid: UID,
            caseInsensitivePaths: true,
            readCensus: () => ({ ok: true, paths: [join(dir.toUpperCase(), 'F.TXT')] }),
            write: (text) => output.push(text),
        });
        expect(code).toBe(0);
        expect(output.join('')).toContain(`skip: ${dir} (open handle)`);
        expect(existsSync(dir)).toBe(true);
    });

    it('returns exit 2 and touches nothing for an unknown argument', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const { code, output } = run(['--apply', '/'], root, { ok: true, paths: [] });
        expect(code).toBe(2);
        expect(output).toContain('Usage');
        expect(existsSync(dir)).toBe(true);
    });
});

describe('parseCleanScratchArgs', () => {
    it('maps no arguments to a dry run and --apply to apply', () => {
        expect(parseCleanScratchArgs([])).toEqual({ kind: 'dryRun' });
        expect(parseCleanScratchArgs(['--apply'])).toEqual({ kind: 'apply' });
    });

    it.each([
        ['--apply', '/'],
        ['/'],
        ['/private/tmp'],
        ['--root', 'x'],
        ['--help'],
        ['--dry-run'],
        ['--apply=1'],
        ['-y'],
    ])('rejects %j as a usage error', (...argv) => {
        expect(parseCleanScratchArgs(argv)).toEqual({ kind: 'usage' });
    });
});

describe('open path census parsing', () => {
    it('collects absolute n fields and ignores non-path names', () => {
        const output = 'p100\nfcwd\nn/private/tmp/sourdaw-a\nf4\nn*:8080\nn->0xabc\nn/private/tmp/lanes-b/x\n';
        expect(parseLsofPaths(output)).toEqual(['/private/tmp/sourdaw-a', '/private/tmp/lanes-b/x']);
    });

    it('rejects output that is not lsof field output', () => {
        expect(parseLsofPaths('')).toBeUndefined();
        expect(parseLsofPaths('lsof: WARNING: something\n')).toBeUndefined();
    });

    it('maps macOS alias prefixes to their real location only on darwin', () => {
        expect(normalizeOpenPath('/tmp/sourdaw-a/x', 'darwin')).toBe('/private/tmp/sourdaw-a/x');
        expect(normalizeOpenPath('/TMP/sourdaw-a/x', 'darwin')).toBe('/private/tmp/sourdaw-a/x');
        expect(normalizeOpenPath('/var/folders/z', 'darwin')).toBe('/private/var/folders/z');
        expect(normalizeOpenPath('/Var/folders/z', 'darwin')).toBe('/private/var/folders/z');
        expect(normalizeOpenPath('/ETC/hosts', 'darwin')).toBe('/private/etc/hosts');
        expect(normalizeOpenPath('/TMP', 'darwin')).toBe('/private/tmp');
        expect(normalizeOpenPath('/private/tmp/y', 'darwin')).toBe('/private/tmp/y');
        expect(normalizeOpenPath('/tmpfoo/y', 'darwin')).toBe('/tmpfoo/y');
        expect(normalizeOpenPath('/TMPfoo/y', 'darwin')).toBe('/TMPfoo/y');
        expect(normalizeOpenPath('/tmp/sourdaw-a', 'linux')).toBe('/tmp/sourdaw-a');
        expect(normalizeOpenPath('/TMP/sourdaw-a', 'linux')).toBe('/TMP/sourdaw-a');
    });
});

describe('interpretLsofResult', () => {
    const fieldOutput = 'p100\nfcwd\nn/tmp/sourdaw-a\n';

    it('accepts exit 0 with field output and normalizes the paths', () => {
        expect(interpretLsofResult({ signal: null, status: 0, stdout: fieldOutput }, 'darwin')).toEqual({
            ok: true,
            paths: ['/private/tmp/sourdaw-a'],
        });
    });

    it.skipIf(process.platform !== 'darwin')(
        'skips a /private/tmp entry when darwin lsof reports an uppercase /TMP alias',
        () => {
            const dir = realpathSync(mkdtempSync('/private/tmp/sourdaw-lsof-case-'));
            tempDirs.push(dir);
            writeFileSync(join(dir, 'f.txt'), 'data');
            const name = basename(dir);
            const census = interpretLsofResult(
                { signal: null, status: 0, stdout: `p100\nfcwd\nn/TMP/${name}/f.txt\n` },
                'darwin'
            );
            expect(census).toEqual({ ok: true, paths: [`/private/tmp/${name}/f.txt`] });
            if (!census.ok) {
                throw new Error('expected successful census');
            }

            const result = planScratchCleanup({
                roots: [{ path: '/private/tmp', matches: (candidate) => candidate === name, allowsDirectories: true }],
                now: staleNow(),
                uid: UID,
                openPaths: census.paths,
                caseInsensitivePaths: false,
            });
            expect(result.deletions).toEqual([]);
            expect(result.skips).toEqual([{ path: dir, reason: 'open handle' }]);
        }
    );

    it('fails on a non-zero exit even when it produced output', () => {
        const census = interpretLsofResult({ signal: null, status: 1, stdout: fieldOutput }, 'darwin');
        expect(census.ok).toBe(false);
    });

    it('fails when the process ended on a signal', () => {
        const census = interpretLsofResult({ signal: 'SIGKILL', status: null, stdout: fieldOutput }, 'darwin');
        expect(census.ok).toBe(false);
        expect(census.ok ? '' : census.reason).toContain('SIGKILL');
    });

    it('fails on exit status 2', () => {
        const census = interpretLsofResult({ signal: null, status: 2, stdout: fieldOutput }, 'darwin');
        expect(census.ok).toBe(false);
    });

    it('fails when the process could not run or timed out', () => {
        const census = interpretLsofResult(
            { error: new Error('spawnSync lsof ETIMEDOUT'), signal: null, status: 0, stdout: fieldOutput },
            'darwin'
        );
        expect(census.ok).toBe(false);
    });

    it('fails on exit 0 with output that is not field format', () => {
        const census = interpretLsofResult({ signal: null, status: 0, stdout: 'lsof: WARNING: odd\n' }, 'darwin');
        expect(census.ok).toBe(false);
    });
});

describe('cleanScratch CLI', () => {
    it('exits 2 for a path argument before reading any root', () => {
        const result = spawnSync(process.execPath, [join(repositoryRoot, 'scripts', 'cleanScratch.ts'), '/'], {
            encoding: 'utf8',
        });
        expect(result.status).toBe(2);
        expect(result.stdout).toContain('Usage');
        expect(result.stdout).not.toContain('delete');
    });
});
