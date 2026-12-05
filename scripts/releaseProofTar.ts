import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { entries, type ReadEntry } from 'tar';

const MAX_DECOMPRESSION_RATIO = 1000;
type ReadTarEntry = (entry: ReadEntry) => Promise<void>;

export async function readDecodedTar(
    decoded: AsyncIterable<Uint8Array>,
    maxMetaEntrySize: number,
    readEntry: ReadTarEntry
): Promise<void> {
    const chunks = decoded[Symbol.asyncIterator]();
    // TAR stops at its own terminator. Keep the decoder available until it has verified gzip EOF.
    const archive = {
        [Symbol.asyncIterator]: () => ({ next: () => chunks.next() }),
    };
    try {
        for await (const entry of entries(archive, { strict: true, maxMetaEntrySize })) {
            await readEntry(entry);
        }
        let remaining = await chunks.next();
        while (!remaining.done) {
            remaining = await chunks.next();
        }
    } finally {
        await chunks.return?.();
    }
}

export async function readGzipTar(path: string, maxMetaEntrySize: number, readEntry: ReadTarEntry): Promise<void> {
    const input = createReadStream(path);
    await pipeline(input, createGunzip(), async (decoded: AsyncIterable<Uint8Array>) => {
        async function* boundedChunks(): AsyncIterableIterator<Uint8Array> {
            let expanded = 0;
            for await (const chunk of decoded) {
                expanded += chunk.byteLength;
                if (expanded > input.bytesRead * MAX_DECOMPRESSION_RATIO) {
                    throw new Error('release archive limit exceeded: TAR decompression ratio');
                }
                yield chunk;
            }
        }
        await readDecodedTar(boundedChunks(), maxMetaEntrySize, readEntry);
    });
}
