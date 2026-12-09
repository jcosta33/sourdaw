import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

export const PCM_WINDOW_BYTES = 256 * 1024;
let pcmReadTail = Promise.resolve();

export type ProjectFileSnapshot = {
    arrayBuffer: () => Promise<ArrayBuffer>;
    size?: number;
    slice?: (start: number, end: number) => { arrayBuffer: () => Promise<ArrayBuffer> };
};

export type ProjectPcmFile = { path: string; byteLength: number; sha256: string };

export async function readProjectPcmChannel(
    file: ProjectFileSnapshot,
    entry: ProjectPcmFile,
    checkCurrent: () => void,
    copy?: (frames: Float32Array<ArrayBuffer>, startFrame: number) => void,
    boundedWrite?: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>
): Promise<void> {
    function integrityError(): Error {
        return new Error(`Project file failed integrity verification: ${entry.path}`);
    }

    const fileSize = file.size;
    if (fileSize !== undefined && fileSize !== entry.byteLength) {
        throw integrityError();
    }
    const slice = fileSize === undefined ? undefined : file.slice?.bind(file);
    if (boundedWrite && !slice && entry.byteLength > PCM_WINDOW_BYTES) {
        throw new Error(`Project PCM does not support bounded reads: ${entry.path}`);
    }
    const windowBytes = slice ? PCM_WINDOW_BYTES : entry.byteLength;

    // Keep the turn until any pending Blob read has settled and its scratch
    // bytes have been consumed, even when the open has been superseded.
    const previousRead = pcmReadTail;
    const turn = Promise.withResolvers<void>();
    pcmReadTail = turn.promise;
    try {
        await previousRead;
        const digest = sha256.create();
        for (let start = 0; start < entry.byteLength; start += windowBytes) {
            const end = Math.min(start + windowBytes, entry.byteLength);
            checkCurrent();
            const bytes = await (slice ? slice(start, end) : file).arrayBuffer();
            checkCurrent();
            if (bytes.byteLength !== end - start) {
                throw integrityError();
            }
            digest.update(new Uint8Array(bytes));
            copy?.(new Float32Array(bytes), start / Float32Array.BYTES_PER_ELEMENT);
            if (boundedWrite) {
                await boundedWrite(new Uint8Array(bytes));
                checkCurrent();
            }
        }
        if (`sha256:${bytesToHex(digest.digest())}` !== entry.sha256) {
            throw integrityError();
        }
    } finally {
        turn.resolve();
    }
}
