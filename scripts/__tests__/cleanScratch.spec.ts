import { spawnSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    lutimesSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    applyScratchCleanup,
    defaultScratchRoots,
    normalizeOpenPath,
    parseCleanScratchArgs,
    parseLsofPaths,
    planScratchCleanup,
    runCleanScratch,
} from '../cleanScratch.ts';

import type { OpenPathCensus, ScratchRoot } from '../cleanScratch.ts';

const HOUR = 60 * 60 * 1000;
// Staleness uses the newest of mtime, ctime and birthtime, and ctime cannot be backdated. Fixtures
// are created for real, so "stale" cases run with a clock 30 hours ahead and "fresh" cases with the
// real clock. The CLI resolves home through os.userInfo; that is not unit tested.
const STALE_NOW = Date.now() + 30 * HOUR;
const UID = process.getuid?.() ?? -1;
const repositoryRoot = join(import.meta.dirname, '..', '..');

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
    const when = new Date(STALE_NOW - HOUR);
    lutimesSync(path, when, when);
}

function tmpRoot(dir: string): ScratchRoot {
    return { ...defaultScratchRoots('/unused')[0], path: dir };
}

function ghRoot(dir: string): ScratchRoot {
    return { ...defaultScratchRoots('/unused')[1], path: dir };
}

function plan(roots: ScratchRoot[], openPaths: string[] = [], now = STALE_NOW) {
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

describe('planScratchCleanup eligibility', () => {
    it('plans a stale matching directory and file, and apply removes both', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const file = makeFile(join(root, 'lanes-old.log'));

        const result = plan([tmpRoot(root)]);
        expect(result.deletions.map((deletion) => deletion.path).sort()).toEqual([file, dir].sort());
        expect(result.deletions.find((deletion) => deletion.path === dir)?.bytes).toBeGreaterThan(0);

        const applied = applyScratchCleanup(result, { now: STALE_NOW, uid: UID });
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

        applyScratchCleanup(result, { now: STALE_NOW, uid: UID });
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
            now: STALE_NOW,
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
        expect(result.skips).toEqual([{ path: dir, reason: 'name contains a control character' }]);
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
        const realDev = lstatSync(root).dev;

        const result = planScratchCleanup({
            roots: [tmpRoot(root)],
            now: STALE_NOW,
            uid: UID,
            openPaths: [],
            rootDev: realDev + 1,
        });

        expect(result.deletions).toEqual([]);
        expect(result.skips.map((skip) => skip.reason)).toEqual([
            'crosses a filesystem boundary',
            'crosses a filesystem boundary',
        ]);
        expect(existsSync(dir)).toBe(true);
        expect(existsSync(file)).toBe(true);
    });

    it('plans the same entries when the root device matches', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-same-device'));
        const result = planScratchCleanup({
            roots: [tmpRoot(root)],
            now: STALE_NOW,
            uid: UID,
            openPaths: [],
            rootDev: lstatSync(root).dev,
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
        const result = plan([tmpRoot(root)]);

        markFresh(touched);
        const applied = applyScratchCleanup(result, { now: STALE_NOW, uid: UID });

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
        const applied = applyScratchCleanup(result, { now: STALE_NOW, uid: UID });

        expect(applied.failures).toEqual([{ path: dir, reason: 'modified since planning' }]);
        expect(existsSync(join(dir, 'a', 'b', 'late.txt'))).toBe(true);
    });

    it('refuses an entry when a .git appeared inside it after planning', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-late-git'));
        mkdirSync(join(dir, 'sub'));
        const result = plan([tmpRoot(root)]);

        mkdirSync(join(dir, 'sub', '.git'));
        const applied = applyScratchCleanup(result, { now: STALE_NOW, uid: UID });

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
        const applied = applyScratchCleanup(result, { now: STALE_NOW, uid: UID });

        expect(applied.failures).toEqual([{ path: swapped, reason: 'type changed since planning' }]);
        expect(existsSync(join(target, 'f.txt'))).toBe(true);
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
            { now: STALE_NOW, uid: UID }
        );

        expect(applied.failures).toEqual([{ path: dir, reason: 'filesystem changed since planning' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('refuses an entry whose owner differs from the current user', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-reowned'));
        const result = plan([tmpRoot(root)]);

        const applied = applyScratchCleanup(result, { now: STALE_NOW, uid: UID + 1 });

        expect(applied.failures).toEqual([{ path: dir, reason: 'owner changed since planning' }]);
        expect(existsSync(dir)).toBe(true);
    });

    it('reports a vanished entry as a failure', () => {
        const root = tempDir();
        const gone = makeDir(join(root, 'sourdaw-gone'));
        const result = plan([tmpRoot(root)]);

        rmSync(gone, { recursive: true });
        const applied = applyScratchCleanup(result, { now: STALE_NOW, uid: UID });

        expect(applied.deleted).toEqual([]);
        expect(applied.failures).toHaveLength(1);
    });
});

describe('runCleanScratch', () => {
    function run(argv: string[], root: string, census: OpenPathCensus) {
        const output: string[] = [];
        const code = runCleanScratch(argv, {
            roots: [tmpRoot(root)],
            now: STALE_NOW,
            uid: UID,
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

    it('exits 1 when a deletion fails', () => {
        const root = tempDir();
        const dir = makeDir(join(root, 'sourdaw-old'));
        const output: string[] = [];
        const code = runCleanScratch(['--apply'], {
            roots: [tmpRoot(root)],
            now: STALE_NOW,
            uid: UID,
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
        expect(normalizeOpenPath('/var/folders/z', 'darwin')).toBe('/private/var/folders/z');
        expect(normalizeOpenPath('/private/tmp/y', 'darwin')).toBe('/private/tmp/y');
        expect(normalizeOpenPath('/tmpfoo/y', 'darwin')).toBe('/tmpfoo/y');
        expect(normalizeOpenPath('/tmp/sourdaw-a', 'linux')).toBe('/tmp/sourdaw-a');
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
