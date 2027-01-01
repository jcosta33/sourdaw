import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import {
    PCM_WINDOW_BYTES,
    readProjectPcmChannel,
    type ProjectFileSnapshot,
    type ProjectPcmFile,
} from './readProjectPcmChannel';

type ProjectPcmWriter = {
    write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
    close: () => Promise<void>;
    abort: () => Promise<void>;
};

type ProjectFileHandle = {
    getFile: () => Promise<ProjectFileSnapshot>;
    createWritable: () => Promise<ProjectPcmWriter>;
};

export type ProjectPcmDirectory = {
    getFileHandle: (name: string, options?: { create?: boolean }) => Promise<ProjectFileHandle>;
    removeEntry: (name: string) => Promise<void>;
};

const FRAME_BYTES = Float32Array.BYTES_PER_ELEMENT;
const WINDOW_FRAMES = PCM_WINDOW_BYTES / FRAME_BYTES;
const HASH_WINDOWS_PER_YIELD = 16;

function* stagePcmWindows(
    buffer: AudioBuffer,
    channel: number,
    checkCurrent: () => void
): Generator<Uint8Array<ArrayBuffer>> {
    const scratch = new Float32Array(Math.min(WINDOW_FRAMES, buffer.length));
    for (let start = 0; start < buffer.length; start += WINDOW_FRAMES) {
        checkCurrent();
        const frames = scratch.subarray(0, Math.min(WINDOW_FRAMES, buffer.length - start));
        buffer.copyFromChannel(frames, channel, start);
        yield new Uint8Array(frames.buffer, frames.byteOffset, frames.byteLength);
    }
}

function isMissingFile(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'NotFoundError';
}

async function findPcmFile(directory: ProjectPcmDirectory, name: string): Promise<ProjectFileHandle | null> {
    try {
        return await directory.getFileHandle(name);
    } catch (error) {
        if (!isMissingFile(error)) {
            throw error;
        }
        return null;
    }
}

async function verifyPcmFile(
    file: ProjectFileHandle,
    entry: ProjectPcmFile,
    checkCurrent: () => void,
    failureMessage: string
): Promise<void> {
    try {
        checkCurrent();
        const snapshot = await file.getFile();
        checkCurrent();
        await readProjectPcmChannel(snapshot, entry, checkCurrent);
    } catch (error) {
        checkCurrent();
        throw new Error(failureMessage, { cause: error });
    }
}

async function removeEmptyPcmFile(
    directory: ProjectPcmDirectory,
    name: string,
    file: ProjectFileHandle
): Promise<void> {
    try {
        if ((await file.getFile()).size === 0) {
            await directory.removeEntry(name);
        }
    } catch (error) {
        if (!isMissingFile(error)) {
            throw error;
        }
    }
}

async function stageNewPcmFile({
    directory,
    name,
    windows,
    expectedHash,
    checkCurrent,
}: {
    directory: ProjectPcmDirectory;
    name: string;
    windows: Iterable<Uint8Array<ArrayBuffer>>;
    expectedHash: string;
    checkCurrent: () => void;
}): Promise<void> {
    checkCurrent();
    const file = await directory.getFileHandle(name, { create: true });
    let existingContent = false;
    let writer: ProjectPcmWriter | undefined;
    try {
        checkCurrent();
        const { size } = await file.getFile();
        existingContent = size !== undefined && size > 0;
        if (existingContent) {
            throw new Error(`Existing project content differs: ${name}`);
        }
        checkCurrent();
        writer = await file.createWritable();
        checkCurrent();
        const digest = sha256.create();
        for (const bytes of windows) {
            digest.update(bytes);
            await writer.write(bytes);
            checkCurrent();
        }
        if (`sha256:${bytesToHex(digest.digest())}` !== expectedHash) {
            throw new Error(`Project PCM changed while staging: ${name}`);
        }
        checkCurrent();
        await writer.close();
    } catch (error) {
        try {
            await writer?.abort();
            // A folder Save holds the project audio storage lock through cleanup.
            // getFileHandle creates an empty entry before the writer opens.
            if (!existingContent) {
                await removeEmptyPcmFile(directory, name, file);
            }
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], `Project PCM write and cleanup failed: ${name}`, {
                cause: cleanupError,
            });
        }
        throw error;
    }
}

export async function writeProjectPcmChannel(
    directory: ProjectPcmDirectory,
    buffer: AudioBuffer,
    channel: number,
    checkCurrent: () => void
): Promise<ProjectPcmFile> {
    const digest = sha256.create();
    let hashedWindows = 0;
    for (const bytes of stagePcmWindows(buffer, channel, checkCurrent)) {
        digest.update(bytes);
        hashedWindows++;
        if (hashedWindows % HASH_WINDOWS_PER_YIELD === 0) {
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 0);
            });
            checkCurrent();
        }
    }
    const hash = bytesToHex(digest.digest());
    const name = `channel.${hash}.f32le`;
    const entry = { path: `pcm/${name}`, sha256: `sha256:${hash}`, byteLength: buffer.length * FRAME_BYTES };
    checkCurrent();
    const existing = await findPcmFile(directory, name);
    checkCurrent();
    if (existing) {
        await verifyPcmFile(existing, entry, checkCurrent, `Existing project content differs: ${name}`);
        return entry;
    }

    await stageNewPcmFile({
        directory,
        name,
        windows: stagePcmWindows(buffer, channel, checkCurrent),
        expectedHash: entry.sha256,
        checkCurrent,
    });
    checkCurrent();
    const stored = await directory.getFileHandle(name);
    await verifyPcmFile(stored, entry, checkCurrent, `Project content failed verification after write: ${name}`);
    return entry;
}
