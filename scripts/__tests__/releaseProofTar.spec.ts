import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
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

it('reads every member byte of a highly compressible Git source archive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-tar-'));
    try {
        const source = Buffer.alloc(8 * 1024 * 1024, '\n');
        const archivePath = join(root, 'source.tar.gz');
        const gitEnvironment = Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
        );
        const gitOptions = {
            cwd: root,
            encoding: 'utf8' as const,
            env: { ...gitEnvironment, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
        };
        writeFileSync(join(root, 'source.txt'), source);
        execFileSync('git', ['init', '--quiet'], gitOptions);
        execFileSync('git', ['add', 'source.txt'], gitOptions);
        const tree = execFileSync('git', ['write-tree'], gitOptions).trim();
        execFileSync('git', ['archive', '--format=tar.gz', '-9', `--output=${archivePath}`, tree], gitOptions);
        expect(statSync(archivePath).size).toBeLessThan(source.length / 1000);

        const actual = createHash('sha256');
        await readGzipTar(archivePath, 16_384, async (entry) => {
            expect(entry.path).toBe('source.txt');
            for await (const chunk of entry.body) {
                actual.update(chunk);
            }
        });

        expect(actual.digest('hex')).toBe(createHash('sha256').update(source).digest('hex'));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
