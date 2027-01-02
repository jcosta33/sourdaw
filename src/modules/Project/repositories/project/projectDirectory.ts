import { isProjectVersionTooNewError } from '../../models/ProjectVersionError';

import { fileNameForHash } from './fileNameForHash';
import {
    parseProjectDirectoryManifest,
    PROJECT_DIRECTORY_FORMAT,
    type ProjectDirectoryManifest,
    type ProjectPcmBuffer,
    type StoredFile,
} from './parseProjectDirectoryManifest';
import {
    prepareRegularProjectPcm,
    ProjectPcmDestinationError,
    type ProjectPcmDurabilitySource,
} from './prepareRegularProjectPcm';
import { projectOriginalMedia, type ProjectMediaFile } from './projectOriginalMedia';
import { readProjectPcmChannel, type ProjectFileSnapshot } from './readProjectPcmChannel';
import { type ProjectPcmDirectory, writeProjectPcmChannel } from './writeProjectPcmChannel';

const MANIFEST = 'manifest.json';
const PREVIOUS_MANIFEST = 'manifest.previous.json';

export type { ProjectDirectoryManifest, ProjectPcmBuffer };

export type ProjectDirectoryHandle = ProjectPcmDirectory & {
    getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<ProjectDirectoryHandle>;
};

type StoredPcm = { sampleRate: number; channels: Uint8Array[]; freezeProjectId?: number };

type ProjectDirectoryGeneration<Pcm> = {
    manifest: ProjectDirectoryManifest;
    document: Uint8Array;
    snapshot: string;
    branches?: string;
    media: Map<string, Uint8Array>;
    pcm: Pcm;
};

export type ProjectDirectoryContent = ProjectDirectoryGeneration<Map<string, StoredPcm>>;

type ReopenedPcm = {
    decoded: Map<string, AudioBuffer>;
    frozen: Map<string, StoredPcm & { freezeProjectId: number }>;
    durabilitySources: Map<string, ProjectPcmDurabilitySource>;
};

type CreateAudioBuffer = (channels: number, length: number, sampleRate: number) => AudioBuffer;

type ReopenPcmOptions = {
    createBuffer: CreateAudioBuffer;
    selectDeferred: (snapshot: string) => ReadonlySet<string>;
};

function resolveReopenPcmOptions(input: CreateAudioBuffer | ReopenPcmOptions): ReopenPcmOptions {
    if (typeof input === 'function') {
        return { createBuffer: input, selectDeferred: () => new Set() };
    }
    return input;
}

type WriteProjectDirectoryInput = {
    directory: ProjectDirectoryHandle;
    projectId: string;
    document: Uint8Array;
    snapshot: string;
    branches?: string;
    media: ReadonlyMap<string, Blob>;
    unavailableOriginals: readonly string[];
    pcm: ReadonlyMap<string, AudioBuffer>;
    freezeProjectIdByBufferId?: ReadonlyMap<string, number>;
    isCurrent: () => boolean;
};

async function hashBytes(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
    return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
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

/** Read and verify the committed generation, falling back to the previous valid manifest. */
async function readDirectoryGeneration<Pcm>(
    directory: ProjectDirectoryHandle,
    projectId: string,
    readPcm: (entries: ProjectPcmBuffer[], snapshot: string) => Promise<Pcm>,
    options: {
        checkCurrent: () => void;
        readMedia?: (entry: ProjectMediaFile) => Promise<Uint8Array | undefined>;
    }
): Promise<ProjectDirectoryGeneration<Pcm>> {
    const { checkCurrent } = options;
    const readMedia =
        options.readMedia ?? ((entry: ProjectMediaFile) => readVerifiedFile(directory, entry, checkCurrent));
    let firstError: unknown;
    for (const name of [MANIFEST, PREVIOUS_MANIFEST]) {
        checkCurrent();
        try {
            const rawManifest = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(directory, name));
            const manifest = parseProjectDirectoryManifest(JSON.parse(rawManifest), projectId);
            const document = await readVerifiedFile(directory, manifest.document, checkCurrent);
            const snapshotBytes = await readVerifiedFile(directory, manifest.snapshot, checkCurrent);
            const snapshot = new TextDecoder('utf-8', { fatal: true }).decode(snapshotBytes);
            let branches: string | undefined;
            if (manifest.branches) {
                const branchesBytes = await readVerifiedFile(directory, manifest.branches, checkCurrent);
                branches = new TextDecoder('utf-8', { fatal: true }).decode(branchesBytes);
            }
            const media = new Map<string, Uint8Array>();
            for (const entry of manifest.media) {
                const bytes = await readMedia(entry);
                if (bytes) {
                    media.set(entry.assetHash, bytes);
                }
            }
            checkCurrent();
            const pcm = await readPcm(manifest.pcm, snapshot);
            checkCurrent();
            const generation: ProjectDirectoryGeneration<Pcm> = {
                manifest,
                document,
                snapshot,
                media,
                pcm,
            };
            if (branches !== undefined) {
                generation.branches = branches;
            }
            return generation;
        } catch (error) {
            checkCurrent();
            if (error instanceof ProjectPcmDestinationError || isProjectVersionTooNewError(error)) {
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
        { checkCurrent }
    );
}

async function readProjectDirectoryForReopen(
    directory: ProjectDirectoryHandle,
    projectId: string,
    shouldContinue: () => boolean,
    pcmOptions: CreateAudioBuffer | ReopenPcmOptions
): Promise<ProjectDirectoryGeneration<ReopenedPcm>> {
    const { createBuffer, selectDeferred } = resolveReopenPcmOptions(pcmOptions);
    function checkCurrent(): void {
        if (!shouldContinue()) {
            throw new Error('Project directory read was superseded');
        }
    }

    return readDirectoryGeneration(
        directory,
        projectId,
        async (entries, snapshot): Promise<ReopenedPcm> => {
            const deferred = selectDeferred(snapshot);
            const decoded = new Map<string, AudioBuffer>();
            const frozen: ReopenedPcm['frozen'] = new Map();
            const durabilitySources: ReopenedPcm['durabilitySources'] = new Map();
            for (const entry of entries) {
                if (entry.freezeProjectId === undefined) {
                    const { buffer, durabilitySource } = await prepareRegularProjectPcm(
                        entry,
                        pcmChannelLength(entry),
                        checkCurrent,
                        {
                            createBuffer,
                            defer: deferred.has(entry.bufferId),
                            openChannel: (channel, current) => openStoredFile(directory, channel, current),
                        }
                    );
                    if (buffer) {
                        decoded.set(entry.bufferId, buffer);
                    }
                    durabilitySources.set(entry.bufferId, durabilitySource);
                } else {
                    const pcm = await readStoredPcm(directory, entry, checkCurrent);
                    frozen.set(entry.bufferId, { ...pcm, freezeProjectId: entry.freezeProjectId });
                }
            }
            return { decoded, frozen, durabilitySources };
        },
        {
            checkCurrent,
            readMedia: async (entry) =>
                projectOriginalMedia.read(await openStoredFile(directory, entry, checkCurrent), entry, checkCurrent),
        }
    );
}

async function findPreviousManifest(
    directory: ProjectDirectoryHandle,
    projectId: string,
    checkCurrent: () => void
): Promise<Uint8Array | null> {
    let previousManifest: Uint8Array | null = null;
    try {
        const bytes = await readFile(directory, MANIFEST);
        const valid = await readDirectoryGeneration(
            directory,
            projectId,
            (entries) => verifySavedPcm(directory, entries, checkCurrent),
            {
                checkCurrent,
                readMedia: async (entry) => {
                    const file = await openStoredFile(directory, entry, checkCurrent);
                    await projectOriginalMedia.verify(file, entry, checkCurrent);
                    return undefined;
                },
            }
        );
        try {
            const current = parseProjectDirectoryManifest(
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
    return previousManifest;
}

/** Write immutable content first and replace the small manifest only after every byte is verified. */
async function writeProjectDirectory({
    directory,
    projectId,
    document,
    snapshot,
    branches,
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

    let branchesEntry: StoredFile | undefined;
    if (branches !== undefined) {
        const branchesBytes = encoder.encode(branches);
        const branchesHash = await hashBytes(branchesBytes);
        branchesEntry = {
            path: fileNameForHash('branches', branchesHash, 'json'),
            sha256: branchesHash,
            byteLength: branchesBytes.byteLength,
        };
        await writeContentFile(directory, branchesEntry.path, branchesBytes, isCurrent);
    }

    const mediaEntries = await projectOriginalMedia.write(directory, media, checkCurrent, fileNameForHash);
    const pcmEntries = await writePcmFiles(directory, pcm, freezeProjectIdByBufferId, isCurrent);

    const previousManifest = await findPreviousManifest(directory, projectId, checkCurrent);
    if (previousManifest) {
        await writeFile(directory, PREVIOUS_MANIFEST, previousManifest, isCurrent);
    }
    const manifest: ProjectDirectoryManifest = {
        format: PROJECT_DIRECTORY_FORMAT,
        projectId,
        generation: crypto.randomUUID(),
        document: documentEntry,
        snapshot: snapshotEntry,
        media: mediaEntries,
        unavailableOriginals: [...unavailableOriginals],
        pcm: pcmEntries,
    };
    if (branchesEntry !== undefined) {
        manifest.branches = branchesEntry;
    }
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
