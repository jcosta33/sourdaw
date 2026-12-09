import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { entries, type ReadEntry } from 'tar';

const GIT_TAR_BLOCK_BYTES = 20 * 512;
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
        // Git pads the TAR terminator to the end of its final block.
        let trailingBytes = 0;
        let remaining = await chunks.next();
        while (!remaining.done) {
            trailingBytes += remaining.value.byteLength;
            if (trailingBytes > GIT_TAR_BLOCK_BYTES) {
                throw new Error('release archive limit exceeded: TAR trailing padding');
            }
            remaining = await chunks.next();
        }
    } finally {
        await chunks.return?.();
    }
}

export async function readGzipTar(path: string, maxMetaEntrySize: number, readEntry: ReadTarEntry): Promise<void> {
    await pipeline(createReadStream(path), createGunzip(), (decoded: AsyncIterable<Uint8Array>) =>
        readDecodedTar(decoded, maxMetaEntrySize, readEntry)
    );
}
