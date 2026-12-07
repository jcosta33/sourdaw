import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

import { readProjectPcmChannel, type ProjectFileSnapshot } from './readProjectPcmChannel';
import { type ProjectPcmDirectory, writeProjectPcmChannel } from './writeProjectPcmChannel';

const FORMAT = 'sourdaw-project-directory-v1';
const MANIFEST = 'manifest.json';
const PREVIOUS_MANIFEST = 'manifest.previous.json';

type StoredFile = { path: string; sha256: string; byteLength: number };

export type ProjectDirectoryHandle = ProjectPcmDirectory & {
    getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<ProjectDirectoryHandle>;
};

export type ProjectMediaFile = StoredFile & {
    assetHash: string;
};

export type ProjectPcmBuffer = {
    bufferId: string;
    sampleRate: number;
    channels: StoredFile[];
    freezeProjectId?: number;
};

export type ProjectDirectoryManifest = {
    format: typeof FORMAT;
    projectId: string;
    generation: string;
    document: StoredFile;
    snapshot: StoredFile;
    media: ProjectMediaFile[];
    unavailableOriginals: string[];
    pcm: ProjectPcmBuffer[];
};

type StoredPcm = { sampleRate: number; channels: Uint8Array[]; freezeProjectId?: number };

type ProjectDirectoryGeneration<Pcm> = {
    manifest: ProjectDirectoryManifest;
    document: Uint8Array;
    snapshot: string;
    media: Map<string, Uint8Array>;
    pcm: Pcm;
};

export type ProjectDirectoryContent = ProjectDirectoryGeneration<Map<string, StoredPcm>>;

type ReopenedPcm = {
    decoded: Map<string, AudioBuffer>;
    frozen: Map<string, StoredPcm & { freezeProjectId: number }>;
};

type CreateAudioBuffer = (channels: number, length: number, sampleRate: number) => AudioBuffer;

class ProjectPcmDestinationError extends Error {}

type WriteProjectDirectoryInput = {
    directory: ProjectDirectoryHandle;
    projectId: string;
    document: Uint8Array;
    snapshot: string;
    media: ReadonlyMap<string, Blob>;
    unavailableOriginals: readonly string[];
    pcm: ReadonlyMap<string, AudioBuffer>;
    freezeProjectIdByBufferId?: ReadonlyMap<string, number>;
    isCurrent: () => boolean;
};

function isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

async function hashBytes(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
    return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function fileNameForHash(prefix: string, hash: string, extension: string): string {
    if (!isSha256(hash)) {
        throw new Error('Invalid project media hash');
    }
    return `${prefix}.${hash.slice(7)}.${extension}`;
}

function isStoredFile(value: unknown): value is StoredFile {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const file = value as Record<string, unknown>;
    return (
        typeof file.path === 'string' &&
        typeof file.byteLength === 'number' &&
        Number.isSafeInteger(file.byteLength) &&
        file.byteLength > 0 &&
        isSha256(file.sha256)
    );
}

function parseMedia(values: unknown[]): ProjectMediaFile[] {
    const media: ProjectMediaFile[] = [];
    const seen = new Set<string>();
    for (const value of values) {
        if (!isStoredFile(value) || !('assetHash' in value) || !isSha256(value.assetHash)) {
            throw new Error('Project manifest names invalid media');
        }
        const { assetHash, path, sha256, byteLength } = value;
        if (
            sha256 !== assetHash ||
            path !== `media/${fileNameForHash('asset', assetHash, 'bin')}` ||
            seen.has(assetHash)
        ) {
            throw new Error('Project manifest names invalid media');
        }
        seen.add(assetHash);
        media.push({ assetHash, path, sha256, byteLength });
    }
    return media;
}

function parseUnavailableOriginals(values: unknown[], media: readonly ProjectMediaFile[]): string[] {
    const unavailable: string[] = [];
    const owned = new Set(media.map((entry) => entry.assetHash));
    for (const hash of values) {
        if (!isSha256(hash) || owned.has(hash) || unavailable.includes(hash)) {
            throw new Error('Project manifest names invalid unavailable original');
        }
        unavailable.push(hash);
    }
    return unavailable;
}

function isPcmMetadata(value: unknown): value is Record<string, unknown> & {
    bufferId: string;
    sampleRate: number;
    channels: unknown[];
} {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const entry = value as Record<string, unknown>;
    return (
        typeof entry.bufferId === 'string' &&
        entry.bufferId.length > 0 &&
        typeof entry.sampleRate === 'number' &&
        Number.isFinite(entry.sampleRate) &&
        entry.sampleRate > 0 &&
        Array.isArray(entry.channels) &&
        entry.channels.length > 0 &&
        entry.channels.length <= 32 &&
        (entry.freezeProjectId === undefined ||
            (typeof entry.freezeProjectId === 'number' &&
                Number.isSafeInteger(entry.freezeProjectId) &&
                entry.freezeProjectId > 0))
    );
}

function parsePcm(values: unknown[]): ProjectPcmBuffer[] {
    const pcm: ProjectPcmBuffer[] = [];
    const seen = new Set<string>();
    for (const value of values) {
        if (!isPcmMetadata(value) || seen.has(value.bufferId)) {
            throw new Error('Project manifest names invalid PCM');
        }
        const channels: StoredFile[] = [];
        for (const channel of value.channels) {
            if (
                !isStoredFile(channel) ||
                channel.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0 ||
                channel.path !== `pcm/${fileNameForHash('channel', channel.sha256, 'f32le')}`
            ) {
                throw new Error('Project manifest names invalid PCM');
            }
            channels.push(channel);
        }
        seen.add(value.bufferId);
        const parsed: ProjectPcmBuffer = {
            bufferId: value.bufferId,
            sampleRate: value.sampleRate,
            channels,
        };
        if (typeof value.freezeProjectId === 'number') {
            parsed.freezeProjectId = value.freezeProjectId;
        }
        pcm.push(parsed);
    }
    return pcm;
}

function parseManifest(value: unknown, projectId: string): ProjectDirectoryManifest {
    if (typeof value !== 'object' || value === null) {
        throw new Error('Project manifest is not an object');
    }
    const manifest = value as Record<string, unknown>;
    if (
        manifest.format !== FORMAT ||
        manifest.projectId !== projectId ||
        typeof manifest.generation !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(manifest.generation) ||
        !isStoredFile(manifest.document) ||
        !isStoredFile(manifest.snapshot) ||
        !Array.isArray(manifest.media) ||
        !Array.isArray(manifest.unavailableOriginals) ||
        !Array.isArray(manifest.pcm)
    ) {
        throw new Error('Project manifest has an unsupported shape');
    }
    const document = manifest.document;
    const snapshot = manifest.snapshot;
    if (
        document.path !== fileNameForHash('document', document.sha256, 'sdaw') ||
        snapshot.path !== fileNameForHash('snapshot', snapshot.sha256, 'json')
    ) {
        throw new Error('Project manifest names an invalid document');
    }
    const media = parseMedia(manifest.media);
    const unavailableOriginals = parseUnavailableOriginals(manifest.unavailableOriginals, media);
    const pcm = parsePcm(manifest.pcm);
    return {
        format: FORMAT,
        projectId,
        generation: manifest.generation,
        document,
        snapshot,
        media,
        unavailableOriginals,
        pcm,
    };
}

async function readFile(directory: ProjectDirectoryHandle, name: string): Promise<Uint8Array> {
    const handle = await directory.getFileHandle(name);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
}

async function openStoredFile(
    directory: ProjectDirectoryHandle,
    entry: StoredFile,
    checkCurrent: () => void
): Promise<ProjectFileSnapshot> {
    let parent = directory;
    let name = entry.path;
    checkCurrent();
    if (entry.path.startsWith('media/')) {
        parent = await directory.getDirectoryHandle('media');
        name = entry.path.slice(6);
    } else if (entry.path.startsWith('pcm/')) {
        parent = await directory.getDirectoryHandle('pcm');
        name = entry.path.slice(4);
    }
    checkCurrent();
    const handle = await parent.getFileHandle(name);
    checkCurrent();
    return handle.getFile();
}

async function readVerifiedFile(
    directory: ProjectDirectoryHandle,
    entry: StoredFile,
    checkCurrent: () => void = () => {}
): Promise<Uint8Array> {
    const file = await openStoredFile(directory, entry, checkCurrent);
    checkCurrent();
    const bytes = new Uint8Array(await file.arrayBuffer());
    checkCurrent();
    if (bytes.byteLength !== entry.byteLength || (await hashBytes(bytes)) !== entry.sha256) {
        throw new Error(`Project file failed integrity verification: ${entry.path}`);
    }
    return bytes;
}

function requireProjectWriteAuthority(isCurrent: () => boolean): void {
    if (!isCurrent()) {
        throw new Error('Project changed before media write');
    }
}

async function writeFile(
    directory: ProjectDirectoryHandle,
    name: string,
    bytes: Uint8Array,
    isCurrent: () => boolean
): Promise<void> {
    requireProjectWriteAuthority(isCurrent);
    const handle = await directory.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
        requireProjectWriteAuthority(isCurrent);
        const writeBytes = new Uint8Array(bytes.byteLength);
        writeBytes.set(bytes);
        await writable.write(writeBytes);
        requireProjectWriteAuthority(isCurrent);
        await writable.close();
    } catch (error) {
        await writable.abort().catch(() => undefined);
        throw error;
    }
}

async function writeContentFile(
    directory: ProjectDirectoryHandle,
    name: string,
    bytes: Uint8Array,
    isCurrent: () => boolean
): Promise<void> {
    try {
        const present = await readFile(directory, name);
        if ((await hashBytes(present)) !== (await hashBytes(bytes))) {
            throw new Error(`Existing project content differs: ${name}`);
        }
        return;
    } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
            throw error;
        }
    }
    await writeFile(directory, name, bytes, isCurrent);
    const written = await readFile(directory, name);
    if ((await hashBytes(written)) !== (await hashBytes(bytes))) {
        throw new Error(`Project content failed verification after write: ${name}`);
    }
}

const MEDIA_WINDOW_BYTES = 256 * 1024;

async function hashMediaWindows(
    source: { size?: number; slice?: (start: number, end: number) => { arrayBuffer: () => Promise<ArrayBuffer> } },
    byteLength: number,
    checkCurrent: () => void,
    write?: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>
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
    directory: ProjectDirectoryHandle,
    entry: StoredFile,
    checkCurrent: () => void
): Promise<void> {
    const file = await openStoredFile(directory, entry, checkCurrent);
    checkCurrent();
    if ((await hashMediaWindows(file, entry.byteLength, checkCurrent)) !== entry.sha256) {
        throw new Error(`Project file failed integrity verification: ${entry.path}`);
    }
    checkCurrent();
}

async function stageOriginalMedia(
    directory: ProjectDirectoryHandle,
    name: string,
    blob: Blob,
    entry: ProjectMediaFile,
    checkCurrent: () => void
): Promise<void> {
    checkCurrent();
    const file = await directory.getFileHandle(name, { create: true });
    checkCurrent();
    const snapshot = await file.getFile();
    checkCurrent();
    if (snapshot.size !== 0) {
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
    directory: ProjectDirectoryHandle,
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
    directory: ProjectDirectoryHandle,
    media: ReadonlyMap<string, Blob>,
    isCurrent: () => boolean
): Promise<ProjectMediaFile[]> {
    function checkCurrent(): void {
        requireProjectWriteAuthority(isCurrent);
    }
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
            await stageOriginalMedia(mediaDirectory, name, blob, entry, checkCurrent);
        }
        try {
            await verifyStoredMedia(directory, entry, checkCurrent);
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

async function writeFrozenPcmChannel(
    directory: ProjectDirectoryHandle,
    samples: Float32Array,
    isCurrent: () => boolean
): Promise<StoredFile> {
    const bytes = new Uint8Array(samples.byteLength);
    bytes.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    const hash = await hashBytes(bytes);
    const name = fileNameForHash('channel', hash, 'f32le');
    await writeContentFile(directory, name, bytes, isCurrent);
    return { path: `pcm/${name}`, sha256: hash, byteLength: bytes.byteLength };
}

async function writePcmFiles(
    directory: ProjectDirectoryHandle,
    pcm: ReadonlyMap<string, AudioBuffer>,
    freezeProjectIdByBufferId: ReadonlyMap<string, number> | undefined,
    isCurrent: () => boolean
): Promise<ProjectPcmBuffer[]> {
    function checkCurrent(): void {
        requireProjectWriteAuthority(isCurrent);
    }

    checkCurrent();
    const pcmDirectory = await directory.getDirectoryHandle('pcm', { create: true });
    checkCurrent();
    const entries: ProjectPcmBuffer[] = [];
    for (const [bufferId, buffer] of pcm) {
        const freezeProjectId = freezeProjectIdByBufferId?.get(bufferId);
        const channels: StoredFile[] = [];
        for (let index = 0; index < buffer.numberOfChannels; index++) {
            if (freezeProjectId === undefined) {
                channels.push(await writeProjectPcmChannel(pcmDirectory, buffer, index, checkCurrent));
            } else {
                channels.push(await writeFrozenPcmChannel(pcmDirectory, buffer.getChannelData(index), isCurrent));
            }
        }
        entries.push({
            bufferId,
            sampleRate: buffer.sampleRate,
            channels,
            freezeProjectId,
        });
    }
    return entries;
}

async function readStoredPcm(
    directory: ProjectDirectoryHandle,
    entry: ProjectPcmBuffer,
    checkCurrent: () => void
): Promise<StoredPcm> {
    const channels = await Promise.all(
        entry.channels.map((channel) => readVerifiedFile(directory, channel, checkCurrent))
    );
    if (channels.some((channel) => channel.byteLength !== channels[0]?.byteLength)) {
        throw new Error(`Project PCM channels differ in length: ${entry.bufferId}`);
    }
    return { sampleRate: entry.sampleRate, channels, freezeProjectId: entry.freezeProjectId };
}

function pcmChannelLength(entry: ProjectPcmBuffer): number {
    const byteLength = entry.channels[0]?.byteLength;
    if (byteLength === undefined || entry.channels.some((channel) => channel.byteLength !== byteLength)) {
        throw new Error(`Project PCM channels differ in length: ${entry.bufferId}`);
    }
    return byteLength;
}

async function verifySavedPcm(
    directory: ProjectDirectoryHandle,
    entries: ProjectPcmBuffer[],
    checkCurrent: () => void
): Promise<void> {
    for (const entry of entries) {
        if (entry.freezeProjectId !== undefined) {
            await readStoredPcm(directory, entry, checkCurrent);
            continue;
        }
        pcmChannelLength(entry);
        for (const channel of entry.channels) {
            const file = await openStoredFile(directory, channel, checkCurrent);
            await readProjectPcmChannel(file, channel, checkCurrent);
        }
    }
}

async function readRegularPcm(
    directory: ProjectDirectoryHandle,
    entry: ProjectPcmBuffer,
    checkCurrent: () => void,
    createBuffer: CreateAudioBuffer
): Promise<AudioBuffer> {
    const byteLength = pcmChannelLength(entry);

    let buffer: AudioBuffer | undefined;
    for (const [index, channel] of entry.channels.entries()) {
        const file = await openStoredFile(directory, channel, checkCurrent);
        await readProjectPcmChannel(file, channel, checkCurrent, (frames, startFrame) => {
            try {
                buffer ??= createBuffer(
                    entry.channels.length,
                    byteLength / Float32Array.BYTES_PER_ELEMENT,
                    entry.sampleRate
                );
                buffer.copyToChannel(frames, index, startFrame);
            } catch (error) {
                throw new ProjectPcmDestinationError('Could not prepare a resident project PCM buffer', {
                    cause: error,
                });
            }
        });
    }
    if (!buffer) {
        throw new Error(`Project directory PCM has no samples: ${entry.bufferId}`);
    }
    return buffer;
}

/** Read and verify the committed generation, falling back to the previous valid manifest. */
async function readDirectoryGeneration<Pcm>(
    directory: ProjectDirectoryHandle,
    projectId: string,
    readPcm: (entries: ProjectPcmBuffer[]) => Promise<Pcm>,
    checkCurrent: () => void,
    readMedia: (entry: ProjectMediaFile) => Promise<Uint8Array | undefined> = (entry) =>
        readVerifiedFile(directory, entry, checkCurrent)
): Promise<ProjectDirectoryGeneration<Pcm>> {
    let firstError: unknown;
    for (const name of [MANIFEST, PREVIOUS_MANIFEST]) {
        checkCurrent();
        try {
            const rawManifest = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(directory, name));
            const manifest = parseManifest(JSON.parse(rawManifest), projectId);
            const document = await readVerifiedFile(directory, manifest.document, checkCurrent);
            const snapshotBytes = await readVerifiedFile(directory, manifest.snapshot, checkCurrent);
            const snapshot = new TextDecoder('utf-8', { fatal: true }).decode(snapshotBytes);
            const media = new Map<string, Uint8Array>();
            for (const entry of manifest.media) {
                const bytes = await readMedia(entry);
                if (bytes) {
                    media.set(entry.assetHash, bytes);
                }
            }
            checkCurrent();
            const pcm = await readPcm(manifest.pcm);
            checkCurrent();
            return { manifest, document, snapshot, media, pcm };
        } catch (error) {
            checkCurrent();
            if (error instanceof ProjectPcmDestinationError) {
                throw error;
            }
            firstError ??= error;
        }
    }
    throw new Error('No valid project manifest generation is available', { cause: firstError });
}

async function readProjectDirectory(
    directory: ProjectDirectoryHandle,
    projectId: string
): Promise<ProjectDirectoryContent> {
    function checkCurrent(): void {}
    return readDirectoryGeneration(
        directory,
        projectId,
        async (entries) => {
            const pcm = new Map<string, StoredPcm>();
            for (const entry of entries) {
                pcm.set(entry.bufferId, await readStoredPcm(directory, entry, checkCurrent));
            }
            return pcm;
        },
        checkCurrent
    );
}

async function readProjectDirectoryForReopen(
    directory: ProjectDirectoryHandle,
    projectId: string,
    shouldContinue: () => boolean,
    createBuffer: CreateAudioBuffer
): Promise<ProjectDirectoryGeneration<ReopenedPcm>> {
    function checkCurrent(): void {
        if (!shouldContinue()) {
            throw new Error('Project directory read was superseded');
        }
    }

    return readDirectoryGeneration(
        directory,
        projectId,
        async (entries): Promise<ReopenedPcm> => {
            const decoded = new Map<string, AudioBuffer>();
            const frozen: ReopenedPcm['frozen'] = new Map();
            for (const entry of entries) {
                if (entry.freezeProjectId === undefined) {
                    decoded.set(entry.bufferId, await readRegularPcm(directory, entry, checkCurrent, createBuffer));
                } else {
                    const pcm = await readStoredPcm(directory, entry, checkCurrent);
                    frozen.set(entry.bufferId, { ...pcm, freezeProjectId: entry.freezeProjectId });
                }
            }
            return { decoded, frozen };
        },
        checkCurrent
    );
}

/** Write immutable content first and replace the small manifest only after every byte is verified. */
async function writeProjectDirectory({
    directory,
    projectId,
    document,
    snapshot,
    media,
    unavailableOriginals,
    pcm,
    freezeProjectIdByBufferId,
    isCurrent,
}: WriteProjectDirectoryInput): Promise<ProjectDirectoryManifest> {
    function checkCurrent(): void {
        requireProjectWriteAuthority(isCurrent);
    }

    const encoder = new TextEncoder();
    const snapshotBytes = encoder.encode(snapshot);
    const documentHash = await hashBytes(document);
    const snapshotHash = await hashBytes(snapshotBytes);
    const documentEntry = {
        path: fileNameForHash('document', documentHash, 'sdaw'),
        sha256: documentHash,
        byteLength: document.byteLength,
    };
    const snapshotEntry = {
        path: fileNameForHash('snapshot', snapshotHash, 'json'),
        sha256: snapshotHash,
        byteLength: snapshotBytes.byteLength,
    };
    await writeContentFile(directory, documentEntry.path, document, isCurrent);
    await writeContentFile(directory, snapshotEntry.path, snapshotBytes, isCurrent);

    const mediaEntries = await writeMediaFiles(directory, media, isCurrent);
    const pcmEntries = await writePcmFiles(directory, pcm, freezeProjectIdByBufferId, isCurrent);

    let previousManifest: Uint8Array | null = null;
    try {
        const bytes = await readFile(directory, MANIFEST);
        const valid = await readDirectoryGeneration(
            directory,
            projectId,
            (entries) => verifySavedPcm(directory, entries, checkCurrent),
            checkCurrent,
            async (entry) => {
                await verifyStoredMedia(directory, entry, checkCurrent);
                return undefined;
            }
        );
        try {
            const current = parseManifest(
                JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
                projectId
            );
            previousManifest =
                current.generation === valid.manifest.generation ? bytes : await readFile(directory, PREVIOUS_MANIFEST);
        } catch {
            previousManifest = await readFile(directory, PREVIOUS_MANIFEST);
        }
    } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
            throw error;
        }
    }
    if (previousManifest) {
        await writeFile(directory, PREVIOUS_MANIFEST, previousManifest, isCurrent);
    }
    const manifest: ProjectDirectoryManifest = {
        format: FORMAT,
        projectId,
        generation: crypto.randomUUID(),
        document: documentEntry,
        snapshot: snapshotEntry,
        media: mediaEntries,
        unavailableOriginals: [...unavailableOriginals],
        pcm: pcmEntries,
    };
    const manifestBytes = encoder.encode(JSON.stringify(manifest));
    await writeFile(directory, MANIFEST, manifestBytes, isCurrent);
    const committed = await readFile(directory, MANIFEST);
    if ((await hashBytes(committed)) !== (await hashBytes(manifestBytes))) {
        throw new Error('Project manifest failed verification after commit');
    }
    if (!isCurrent()) {
        throw new Error('Project changed after manifest commit');
    }
    return manifest;
}

export const projectDirectory = {
    read: readProjectDirectory,
    readForReopen: readProjectDirectoryForReopen,
    write: writeProjectDirectory,
};
