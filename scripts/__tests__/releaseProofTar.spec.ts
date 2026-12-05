import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSync } from 'tar';
import { expect, it } from 'vitest';

import { readDecodedTar, readGzipTar } from '../releaseProofTar';

it('observes a decoder read error after a complete TAR payload', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-tar-'));
    try {
        const source = 'sourdaw source\n';
        writeFileSync(join(root, 'source.txt'), source);
        const tar = Buffer.concat([...createSync({ cwd: root }, ['source.txt'])]);
        const readError = new Error('gzip decoder could not finish reading');
        const decoded = {
            async *[Symbol.asyncIterator]() {
                yield tar;
                throw readError;
            },
        };
        const files = new Map<string, string>();

        await expect(
            readDecodedTar(decoded, 16_384, async (entry) => {
                files.set(entry.path, await entry.text());
            })
        ).rejects.toBe(readError);
        expect(files.get('source.txt')).toBe(source);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it('reads a generated gzip source archive to completion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-tar-'));
    try {
        const source = 'sourdaw source\n';
        const archivePath = join(root, 'source.tar.gz');
        writeFileSync(join(root, 'source.txt'), source);
        createSync({ cwd: root, file: archivePath, gzip: true }, ['source.txt']);
        const files = new Map<string, string>();

        await readGzipTar(archivePath, 16_384, async (entry) => {
            files.set(entry.path, await entry.text());
        });

        expect(files).toEqual(new Map([['source.txt', source]]));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
