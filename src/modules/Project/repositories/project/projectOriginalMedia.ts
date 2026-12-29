import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import type { ProjectFileSnapshot } from './readProjectPcmChannel';
import type { ProjectPcmDirectory } from './writeProjectPcmChannel';

type MediaDirectory = Pick<ProjectPcmDirectory, 'getFileHandle'>;
type MediaRoot = {
    getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<MediaDirectory>;
};

export type ProjectMediaFile = { path: string; sha256: string; byteLength: number; assetHash: string };

const MEDIA_WINDOW_BYTES = 256 * 1024;

async function hashMediaWindows(
    source: { size?: number; slice?: (start: number, end: number) => { arrayBuffer: () => Promise<ArrayBuffer> } },
    byteLength: number,
    checkCurrent: () => void,
    write?: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>
): Promise<string> {
    checkCurrent();
    if (source.size !== byteLength || !source.slice) {
        throw new Error('Project original media has an invalid size or cannot be sliced');
    }
    const digest = sha256.create();
    for (let start = 0; start < byteLength; start += MEDIA_WINDOW_BYTES) {
        const end = Math.min(start + MEDIA_WINDOW_BYTES, byteLength);
        checkCurrent();
        const bytes = new Uint8Array(await source.slice(start, end).arrayBuffer());
        checkCurrent();
        if (bytes.byteLength !== end - start) {
            throw new Error('Project original media window has an invalid length');
        }
        digest.update(bytes);
        if (write) {
            checkCurrent();
            await write(bytes);
            checkCurrent();
        }
    }
    checkCurrent();
    return `sha256:${bytesToHex(digest.digest())}`;
}

async function verifyStoredMedia(
    file: ProjectFileSnapshot,
    entry: ProjectMediaFile,
    checkCurrent: () => void,
    write?: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>
): Promise<void> {
    checkCurrent();
    if ((await hashMediaWindows(file, entry.byteLength, checkCurrent, write)) !== entry.sha256) {
        throw new Error(`Project file failed integrity verification: ${entry.path}`);
    }
    checkCurrent();
}

async function readStoredMedia(
    file: ProjectFileSnapshot,
    entry: ProjectMediaFile,
    checkCurrent: () => void
): Promise<Uint8Array> {
    let destination: Uint8Array | undefined;
    let offset = 0;
    await verifyStoredMedia(file, entry, checkCurrent, (bytes) => {
        destination ??= new Uint8Array(entry.byteLength);
        destination.set(bytes, offset);
        offset += bytes.byteLength;
    });
    if (!destination) {
        throw new Error(`Project original has no bytes: ${entry.path}`);
    }
    return destination;
}

async function stageOriginalMedia(
    directory: MediaDirectory,
    blob: Blob,
    entry: ProjectMediaFile,
    checkCurrent: () => void
): Promise<void> {
    const name = entry.path.slice('media/'.length);
    checkCurrent();
    const file = await directory.getFileHandle(name, { create: true });
    checkCurrent();
    const snapshot = await file.getFile();
    checkCurrent();
    const size = snapshot.size;
    if (size === undefined || size > 0) {
        throw new Error(`Existing project content differs: ${name}`);
    }
    const writer = await file.createWritable();
    try {
        checkCurrent();
        const hash = await hashMediaWindows(blob, entry.byteLength, checkCurrent, (bytes) => writer.write(bytes));
        if (hash !== entry.assetHash) {
            throw new Error(`Project original media changed while staging: ${name}`);
        }
        checkCurrent();
        await writer.close();
        checkCurrent();
    } catch (error) {
        // The create call cannot distinguish our entry from a concurrent creator's empty file.
        try {
            await writer.abort();
        } catch (abortError) {
            throw new AggregateError([error, abortError], `Project original write and abort failed: ${name}`, {
                cause: abortError,
            });
        }
        throw error;
    }
}

async function originalMediaExists(
    directory: MediaDirectory,
    name: string,
    checkCurrent: () => void
): Promise<boolean> {
    try {
        checkCurrent();
        await directory.getFileHandle(name);
        checkCurrent();
        return true;
    } catch (error) {
        checkCurrent();
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
            throw error;
        }
        return false;
    }
}

async function writeMediaFiles(
    directory: MediaRoot,
    media: ReadonlyMap<string, Blob>,
    checkCurrent: () => void,
    fileNameForHash: (prefix: string, hash: string, extension: string) => string
): Promise<ProjectMediaFile[]> {
    checkCurrent();
    const mediaDirectory = await directory.getDirectoryHandle('media', { create: true });
    checkCurrent();
    const entries: ProjectMediaFile[] = [];
    for (const [assetHash, blob] of media) {
        const name = fileNameForHash('asset', assetHash, 'bin');
        const entry = { assetHash, path: `media/${name}`, sha256: assetHash, byteLength: blob.size };
        if ((await hashMediaWindows(blob, entry.byteLength, checkCurrent)) !== assetHash) {
            throw new Error(`Project original media does not match its asset hash: ${assetHash}`);
        }
        const existing = await originalMediaExists(mediaDirectory, name, checkCurrent);
        if (!existing) {
            await stageOriginalMedia(mediaDirectory, blob, entry, checkCurrent);
        }
        try {
            checkCurrent();
            const file = await mediaDirectory.getFileHandle(name);
            checkCurrent();
            const snapshot = await file.getFile();
            checkCurrent();
            await verifyStoredMedia(snapshot, entry, checkCurrent);
        } catch (error) {
            checkCurrent();
            const message = existing
                ? `Existing project content differs: ${name}`
                : `Project content failed verification after write: ${name}`;
            throw new Error(message, { cause: error });
        }
        entries.push(entry);
    }
    return entries;
}

export const projectOriginalMedia = { read: readStoredMedia, verify: verifyStoredMedia, write: writeMediaFiles };
