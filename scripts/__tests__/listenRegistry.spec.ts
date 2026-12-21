import { describe, expect, it } from 'vitest';

import {
    diffSnapshots,
    MAX_REPORTED_CHANGES,
    realLocations,
    snapshotLocations,
    summarizeLocation,
    type EntryKind,
    type EntryStat,
    type ReadOnlyFs,
} from '../listening/runner/registryVerification.ts';

type Node = EntryStat & { content?: string };

function node(kind: EntryKind, extra: Partial<Node> = {}): Node {
    return { kind, size: 1, mtimeMs: 1, ino: 1, ...extra };
}

/** An in-memory filesystem that records what the check listed and read. */
function fakeFs(tree: Record<string, Node>, links: Record<string, string> = {}) {
    const listed: string[] = [];
    const read: string[] = [];
    const fs: ReadOnlyFs = {
        lstat: (path) => tree[path] ?? null,
        realpath: (path) => links[path] ?? path,
        readdir: (path) => {
            listed.push(path);
            const prefix = `${path}/`;
            return Object.keys(tree)
                .filter((candidate) => candidate.startsWith(prefix) && !candidate.slice(prefix.length).includes('/'))
                .map((candidate) => candidate.slice(prefix.length));
        },
        readFile: (path) => {
            read.push(path);
            return new TextEncoder().encode(tree[path]?.content ?? '');
        },
    };
    return { fs, listed, read };
}

const ROOT = '/home/Documents/Sourdaw Projects';

function baseTree(): Record<string, Node> {
    return {
        [ROOT]: node('directory'),
        [`${ROOT}/Song`]: node('directory'),
        [`${ROOT}/Song/deep`]: node('directory'),
        [`${ROOT}/Song/deep/take.sdaw`]: node('file', { size: 100, mtimeMs: 5, ino: 7 }),
        [`${ROOT}/Song/plugin-registry.json`]: node('file', { content: 'one' }),
    };
}

describe('real location verification', () => {
    it('covers the app data, cache, log and default projects locations', () => {
        const locations = realLocations('/home');

        expect(locations).toContain('/home/Library/Application Support/com.sourdaw.app');
        expect(locations).toContain('/home/Library/Caches/com.sourdaw.app');
        expect(locations).toContain('/home/Library/Caches/Sourdaw');
        expect(locations).toContain('/home/Library/Logs/Sourdaw');
        expect(locations).toContain('/home/Documents/Sourdaw Projects');
        expect(locations).toHaveLength(9);
    });

    it('reports nothing for an unchanged tree and summarises it without names', () => {
        const { fs } = fakeFs(baseTree());

        const before = snapshotLocations([ROOT], fs);
        const after = snapshotLocations([ROOT], fs);

        expect(diffSnapshots(before, after)).toEqual({ total: 0, changed: [] });
        const [summary] = before.map(summarizeLocation);
        expect(summary).toMatchObject({ path: ROOT, exists: true, entryCount: 4, registryFiles: 1 });
        expect(summary?.listingSha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(JSON.stringify(summary)).not.toContain('take.sdaw');
    });

    it('detects an in-place modification deep in a subfolder', () => {
        const before = snapshotLocations([ROOT], fakeFs(baseTree()).fs);
        const modified = baseTree();
        modified[`${ROOT}/Song/deep/take.sdaw`] = node('file', { size: 100, mtimeMs: 6, ino: 7 });

        const after = snapshotLocations([ROOT], fakeFs(modified).fs);

        expect(diffSnapshots(before, after)).toEqual({
            total: 1,
            changed: [`${ROOT}: Song/deep/take.sdaw changed`],
        });
        expect(summarizeLocation(before[0]!).listingSha256).not.toBe(summarizeLocation(after[0]!).listingSha256);
    });

    it('detects a replaced inode with the same size and mtime', () => {
        const before = snapshotLocations([ROOT], fakeFs(baseTree()).fs);
        const replaced = baseTree();
        replaced[`${ROOT}/Song/deep/take.sdaw`] = node('file', { size: 100, mtimeMs: 5, ino: 8 });

        const diff = diffSnapshots(before, snapshotLocations([ROOT], fakeFs(replaced).fs));

        expect(diff).toEqual({ total: 1, changed: [`${ROOT}: Song/deep/take.sdaw changed`] });
    });

    it('detects added files, removed files and a changed registry hash', () => {
        const before = snapshotLocations([ROOT], fakeFs(baseTree()).fs);
        const changed = baseTree();
        changed[`${ROOT}/Song/plugin-registry.json`] = node('file', { content: 'two' });
        changed[`${ROOT}/new.wav`] = node('file');
        delete changed[`${ROOT}/Song/deep`];

        const { changed: paths, total } = diffSnapshots(before, snapshotLocations([ROOT], fakeFs(changed).fs));

        expect(total).toBe(4);
        expect(paths).toEqual(
            expect.arrayContaining([
                `${ROOT}: Song/plugin-registry.json changed`,
                `${ROOT}: Song/deep was removed`,
                `${ROOT}: Song/deep/take.sdaw was removed`,
                `${ROOT}: new.wav was added`,
            ])
        );
    });

    it('lists at most twenty changes but counts them all', () => {
        const before = snapshotLocations([ROOT], fakeFs(baseTree()).fs);
        const flooded = baseTree();
        for (let index = 0; index < 50; index += 1) {
            flooded[`${ROOT}/extra-${index}`] = node('file');
        }

        const diff = diffSnapshots(before, snapshotLocations([ROOT], fakeFs(flooded).fs));

        expect(diff.total).toBe(50);
        expect(diff.changed).toHaveLength(MAX_REPORTED_CHANGES);
    });

    it('fails closed past the entry cap instead of passing partially', () => {
        const { fs } = fakeFs(baseTree());

        expect(() => snapshotLocations([ROOT], fs, 3)).toThrow(
            'cannot prove the real locations unchanged: more than 3 entries'
        );
        expect(() => snapshotLocations([ROOT], fs, 4)).not.toThrow();
    });

    it('shares one cap across every location', () => {
        const { fs } = fakeFs({ ...baseTree(), '/other': node('directory'), '/other/a': node('file') });

        expect(() => snapshotLocations([ROOT, '/other'], fs, 4)).toThrow('more than 4 entries');
    });

    it('records a symlink without following it', () => {
        const { fs, listed } = fakeFs({
            [ROOT]: node('directory'),
            [`${ROOT}/link`]: node('symlink'),
            [`${ROOT}/link/inside`]: node('file'),
        });

        const [listing] = snapshotLocations([ROOT], fs);

        expect([...listing!.entries.keys()]).toEqual(['link']);
        expect(listing!.entries.get('link')?.kind).toBe('symlink');
        expect(listed).toEqual([ROOT]);
    });

    it('reads no file other than plugin-registry.json', () => {
        const { fs, read } = fakeFs(baseTree());

        snapshotLocations([ROOT], fs);

        expect(read).toEqual([`${ROOT}/Song/plugin-registry.json`]);
    });

    it('walks a location whose root is a symlink through its target, once', () => {
        const target = '/Volumes/Projects Drive/Sourdaw Projects';
        const linked = (mtimeMs: number): Record<string, Node> => ({
            [ROOT]: node('symlink', { ino: 40 }),
            [target]: node('directory', { ino: 41 }),
            [`${target}/Song.sdaw`]: node('file', { size: 100, mtimeMs, ino: 42 }),
            [`${target}/nested-link`]: node('symlink', { ino: 43 }),
            [`${target}/nested-link/inside`]: node('file'),
        });
        const before = fakeFs(linked(5), { [ROOT]: target });

        const listingBefore = snapshotLocations([ROOT], before.fs);
        const after = snapshotLocations([ROOT], fakeFs(linked(6), { [ROOT]: target }).fs);

        expect([...listingBefore[0]!.entries.keys()].sort()).toEqual(['Song.sdaw', 'nested-link']);
        expect(before.listed).toEqual([target]);
        expect(diffSnapshots(listingBefore, after)).toEqual({
            total: 1,
            changed: [`${ROOT}: Song.sdaw changed`],
        });
    });

    it('reports a location whose root was replaced or retargeted', () => {
        const target = '/Volumes/Projects Drive/Sourdaw Projects';
        const other = '/Volumes/Other/Sourdaw Projects';
        const asDirectory = snapshotLocations([ROOT], fakeFs({ [ROOT]: node('directory', { ino: 40 }) }).fs);
        const asLink = snapshotLocations(
            [ROOT],
            fakeFs(
                { [ROOT]: node('symlink', { ino: 50 }), [target]: node('directory', { ino: 51 }) },
                { [ROOT]: target }
            ).fs
        );
        const retargeted = snapshotLocations(
            [ROOT],
            fakeFs({ [ROOT]: node('symlink', { ino: 50 }), [other]: node('directory', { ino: 52 }) }, { [ROOT]: other })
                .fs
        );

        expect(diffSnapshots(asDirectory, asLink)).toEqual({
            total: 1,
            changed: [`${ROOT}: the location itself changed`],
        });
        expect(diffSnapshots(asLink, retargeted)).toEqual({
            total: 1,
            changed: [`${ROOT}: the location itself changed`],
        });
    });

    it('reports a location whose root is a file and records its stat', () => {
        const before = snapshotLocations([ROOT], fakeFs({ [ROOT]: node('file', { mtimeMs: 1 }) }).fs);
        const after = snapshotLocations([ROOT], fakeFs({ [ROOT]: node('file', { mtimeMs: 2 }) }).fs);

        expect(diffSnapshots(before, after).total).toBe(1);
    });

    it('reports a missing location as absent and a created one as a difference', () => {
        const before = snapshotLocations([ROOT], fakeFs({}).fs);
        const after = snapshotLocations([ROOT], fakeFs(baseTree()).fs);

        expect(before[0]).toMatchObject({ exists: false });
        expect(diffSnapshots(before, after)).toEqual({ total: 1, changed: [`${ROOT}: location was created`] });
    });
});
