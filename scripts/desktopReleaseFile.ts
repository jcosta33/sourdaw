import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { FileHandle } from 'node:fs/promises';

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
export const MAX_JSON_BYTES = 16 * 1024;
const GITHUB_RELEASE_ASSET_LIMIT_BYTES = 2 * 1024 ** 3;
function fail(message: string): never {
    throw new Error(message);
}

export function checkReleaseAssetLimit(name: string, size: number | bigint): void {
    if (size >= GITHUB_RELEASE_ASSET_LIMIT_BYTES) {
        fail(`${name}: GitHub release assets must be smaller than 2 GiB`);
    }
}

export async function openRegularFile(path: string, name: string) {
    const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
        const metadata = await file.stat({ bigint: true });
        if (!metadata.isFile()) {
            fail(`${name}: expected a regular file`);
        }
        if (O_NOFOLLOW === 0) {
            const entry = await lstat(path, { bigint: true });
            if (!entry.isFile() || entry.dev !== metadata.dev || entry.ino !== metadata.ino) {
                fail(`${name}: expected a regular file`);
            }
        }
        return { file, metadata };
    } catch (error) {
        await file.close();
        throw error;
    }
}

export async function* readFileChunks(file: FileHandle, name: string, end: number): AsyncGenerator<Buffer> {
    const stream: AsyncIterable<unknown> = file.createReadStream({ start: 0, end, autoClose: false });
    for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk)) {
            fail(`${name}: expected binary input`);
        }
        yield chunk;
    }
}

export async function* readCandidateFile(
    root: string,
    name: string,
    expectedAssetSize?: number
): AsyncGenerator<Buffer> {
    const { file, metadata } = await openRegularFile(join(root, name), name);
    try {
        if (expectedAssetSize === undefined) {
            if (metadata.size > MAX_JSON_BYTES) {
                fail(`${name}: exceeds ${MAX_JSON_BYTES} bytes`);
            }
        } else {
            checkReleaseAssetLimit(name, metadata.size);
            if (metadata.size !== BigInt(expectedAssetSize)) {
                fail(`${name}: size does not match the manifest`);
            }
        }
        // The inclusive end allows one extra byte to detect growth after stat.
        const end = expectedAssetSize ?? MAX_JSON_BYTES;
        yield* readFileChunks(file, name, end);
    } finally {
        await file.close();
    }
}

export async function hashChunks(chunks: AsyncIterable<Buffer>): Promise<{ size: number; sha256: string }> {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of chunks) {
        size += chunk.length;
        hash.update(chunk);
    }
    return { size, sha256: hash.digest('hex') };
}

export async function checkCandidateFiles(
    root: string,
    names: readonly string[],
    allowedNames: readonly string[] = names
): Promise<void> {
    if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
        fail('candidate filenames must be unique ignoring case');
    }
    const expected = new Set(names);
    const allowed = new Set(allowedNames);
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
        if (!allowed.delete(entry.name)) {
            fail(`unexpected entry ${entry.name}`);
        }
        expected.delete(entry.name);
        if (!entry.isFile()) {
            fail(`${entry.name}: expected a regular file`);
        }
    }
    if (expected.size > 0) {
        fail(`missing candidate file ${Array.from(expected).sort().join(', ')}`);
    }
}
