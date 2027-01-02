import { createSha256Hasher, hashBytesSha256 } from '#/infra/archive/contentHash';
import { createFloat32WavChannelStreamDecoder, createFloat32WavStreamDecoder } from '#/infra/archive/float32WavCodec';
import {
    readRandomAccessZip,
    type RandomAccessZipReader,
    type RandomAccessZipSource,
} from '#/infra/archive/readRandomAccessZip';

import {
    MAX_DOCUMENT_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_SNAPSHOT_BYTES,
    type PortableMediaAsset,
    type PortableProjectManifest,
    type PortableStoredFile,
} from '../../models/PortableProjectBundle';
import { parsePortableProjectManifest } from '../../models/PortableProjectManifestParser';
import { checkProjectDataVersion } from '../../models/ProjectData';
import { createProjectVersionTooNewError } from '../../models/ProjectVersionError';

const STREAM_WINDOW_BYTES = 256 * 1024;
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

export type PortableBundleDurabilitySource = {
    readChannel: (
        channel: number,
        isCurrent: () => boolean,
        write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>
    ) => Promise<void>;
};

export type ReadPortableProjectBundleOptions<TProjectData> = {
    createAudioBuffer: (numberOfChannels: number, length: number, sampleRate: number) => AudioBuffer;
    validateSnapshot: (
        raw: unknown,
        projectId: string
    ) => {
        data: TProjectData;
        expectedBufferIds: readonly string[];
        expectedOriginalHashes: readonly string[];
    };
    shouldContinue?: () => boolean;
    resolveReference?: (asset: PortableMediaAsset, checkContinue: () => void) => Promise<AudioBuffer | null>;
};

export type PortableProjectBundleResult<TProjectData> = {
    manifest: PortableProjectManifest;
    data: TProjectData;
    rootDocumentBytes: Uint8Array | null;
    decodedAudioBuffers: Record<string, AudioBuffer>;
    decodedDurabilitySources: Record<string, PortableBundleDurabilitySource>;
    decodedFreezeProjectIds: Record<string, number>;
    originalMedia: Map<string, Uint8Array>;
    unresolvedReferenceBufferIds: string[];
    unresolvedReferenceOriginals: string[];
    entryOrder: readonly string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertExactCoverage(expected: readonly string[], described: ReadonlySet<string>, label: string): void {
    const expectedSet = new Set(expected);
    if (expectedSet.size !== described.size || [...expectedSet].some((id) => !described.has(id))) {
        throw new Error(`Portable project manifest ${label} coverage disagrees with snapshot references`);
    }
}

async function readVerifiedEntry(
    zip: RandomAccessZipReader,
    stored: PortableStoredFile,
    maxBytes: number,
    checkContinue: () => void
): Promise<Uint8Array<ArrayBuffer>> {
    const entry = zip.entries.get(stored.path);
    if (!entry || entry.uncompressedSize !== stored.byteLength) {
        throw new Error(`Portable bundle entry size mismatch for ${stored.path}`);
    }
    const bytes = await zip.readEntryBytes(stored.path, { maxBytes, checkContinue });
    if (bytes.byteLength !== stored.byteLength || hashBytesSha256(bytes) !== stored.contentHash) {
        throw new Error(`Portable bundle entry integrity verification failed for ${stored.path}`);
    }
    return bytes;
}

function createZipDurabilitySource(
    zip: RandomAccessZipReader,
    asset: PortableMediaAsset
): PortableBundleDurabilitySource {
    return {
        async readChannel(
            channel: number,
            isCurrent: () => boolean,
            write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>
        ): Promise<void> {
            function checkCurrent(): void {
                if (!isCurrent()) {
                    throw new Error('Portable bundle durability read was superseded');
                }
            }
            const sha = createSha256Hasher();
            const decoder = createFloat32WavChannelStreamDecoder(channel, async (bytes) => {
                checkCurrent();
                await write(bytes);
                checkCurrent();
            });
            await zip.streamEntry(
                asset.path,
                async (chunk) => {
                    checkCurrent();
                    sha.update(chunk);
                    await decoder.push(chunk);
                    checkCurrent();
                },
                { windowBytes: STREAM_WINDOW_BYTES, checkContinue: checkCurrent }
            );
            const header = await decoder.finish();
            if (
                sha.digest() !== asset.contentHash ||
                header.sampleRate !== asset.sampleRate ||
                header.numberOfChannels !== asset.numberOfChannels ||
                header.length !== asset.length
            ) {
                throw new Error(`Portable bundle audio asset failed durability verification: ${asset.path}`);
            }
        },
    };
}

type AttachBufferOwnershipInput = {
    asset: PortableMediaAsset;
    buffer: AudioBuffer;
    decodedAudioBuffers: Record<string, AudioBuffer>;
    decodedFreezeProjectIds: Record<string, number>;
    durabilitySource?: PortableBundleDurabilitySource;
    decodedDurabilitySources?: Record<string, PortableBundleDurabilitySource>;
};

function assertManifestPhysicallyLast(zip: RandomAccessZipReader): void {
    const manifestEntry = zip.entries.get('manifest.json');
    if (!manifestEntry) {
        throw new Error('Portable project bundle is missing manifest.json');
    }
    for (const [path, entry] of zip.entries) {
        if (path !== 'manifest.json' && entry.localHeaderOffset >= manifestEntry.localHeaderOffset) {
            throw new Error('Portable project bundle must write manifest.json physically last in the archive');
        }
    }
}

function assertExactZipInventory(zip: RandomAccessZipReader, manifest: PortableProjectManifest): void {
    const { entryOrder } = zip;
    if (entryOrder.at(-1) !== 'manifest.json') {
        throw new Error('Portable project bundle must commit manifest.json as its final ZIP entry');
    }
    assertManifestPhysicallyLast(zip);
    const expected = new Set<string>(['manifest.json', manifest.snapshot.path]);
    if (manifest.document !== undefined) {
        expected.add(manifest.document.path);
    }
    for (const asset of manifest.assets) {
        if (asset.mode === 'embed') {
            expected.add(asset.path);
        }
    }
    for (const orig of manifest.originalMedia) {
        if (orig.mode === 'embed') {
            expected.add(orig.path);
        }
    }
    if (entryOrder.length !== expected.size || entryOrder.some((path) => !expected.has(path))) {
        throw new Error('Portable project bundle ZIP entry inventory disagrees with manifest');
    }
}

function attachBufferOwnership({
    asset,
    buffer,
    decodedAudioBuffers,
    decodedFreezeProjectIds,
    durabilitySource,
    decodedDurabilitySources,
}: AttachBufferOwnershipInput): void {
    for (const bufferId of asset.bufferIds) {
        decodedAudioBuffers[bufferId] = buffer;
        const owner =
            asset.freezeProjectIds && Object.hasOwn(asset.freezeProjectIds, bufferId)
                ? asset.freezeProjectIds[bufferId]
                : undefined;
        if (owner !== undefined) {
            decodedFreezeProjectIds[bufferId] = owner;
        } else if (durabilitySource && decodedDurabilitySources) {
            // `readDurableAudioBufferRevision` rejects `blob-pcm-v1` rows when `freezeProjectId !== undefined`,
            // so freeze-owned buffers must persist via the `channelData` path instead of `persistFolderPcm`.
            decodedDurabilitySources[bufferId] = durabilitySource;
        }
    }
}

async function resolveReferencedAudioAsset<TProjectData>(
    asset: PortableMediaAsset,
    options: ReadPortableProjectBundleOptions<TProjectData>,
    checkContinue: () => void
): Promise<AudioBuffer | null> {
    const resolved = options.resolveReference ? await options.resolveReference(asset, checkContinue) : null;
    if (!resolved) {
        return null;
    }
    if (
        resolved.sampleRate !== asset.sampleRate ||
        resolved.numberOfChannels !== asset.numberOfChannels ||
        resolved.length !== asset.length
    ) {
        throw new Error(`Referenced audio asset dimensions disagree with manifest: ${asset.path}`);
    }
    return resolved;
}

async function decodeManifestAudioAssets<TProjectData>(
    zip: RandomAccessZipReader,
    assets: readonly PortableMediaAsset[],
    options: ReadPortableProjectBundleOptions<TProjectData>,
    checkContinue: () => void
): Promise<{
    decodedAudioBuffers: Record<string, AudioBuffer>;
    decodedDurabilitySources: Record<string, PortableBundleDurabilitySource>;
    decodedFreezeProjectIds: Record<string, number>;
    unresolvedReferenceBufferIds: string[];
}> {
    const decodedAudioBuffers: Record<string, AudioBuffer> = {};
    const decodedDurabilitySources: Record<string, PortableBundleDurabilitySource> = {};
    const decodedFreezeProjectIds: Record<string, number> = {};
    const unresolvedReferenceBufferIds: string[] = [];

    for (const asset of assets) {
        checkContinue();
        if (asset.mode === 'reference') {
            const resolved = await resolveReferencedAudioAsset(asset, options, checkContinue);
            if (!resolved) {
                unresolvedReferenceBufferIds.push(...asset.bufferIds);
                continue;
            }
            attachBufferOwnership({ asset, buffer: resolved, decodedAudioBuffers, decodedFreezeProjectIds });
            continue;
        }

        const entry = zip.entries.get(asset.path);
        if (!entry || entry.uncompressedSize !== asset.byteLength) {
            throw new Error(`Portable bundle audio asset missing or size mismatch: ${asset.path}`);
        }
        const sha = createSha256Hasher();
        const decoder = createFloat32WavStreamDecoder(options.createAudioBuffer);
        await zip.streamEntry(
            asset.path,
            (chunk) => {
                checkContinue();
                sha.update(chunk);
                decoder.push(chunk);
            },
            { windowBytes: STREAM_WINDOW_BYTES, checkContinue }
        );
        const { buffer, header } = decoder.finish();
        if (
            sha.digest() !== asset.contentHash ||
            header.sampleRate !== asset.sampleRate ||
            header.numberOfChannels !== asset.numberOfChannels ||
            header.length !== asset.length
        ) {
            throw new Error(`Portable bundle audio asset failed verification: ${asset.path}`);
        }
        attachBufferOwnership({
            asset,
            buffer,
            decodedAudioBuffers,
            decodedFreezeProjectIds,
            durabilitySource: createZipDurabilitySource(zip, asset),
            decodedDurabilitySources,
        });
    }

    return { decodedAudioBuffers, decodedDurabilitySources, decodedFreezeProjectIds, unresolvedReferenceBufferIds };
}

export async function readPortableProjectBundle<TProjectData>(
    source: RandomAccessZipSource,
    options: ReadPortableProjectBundleOptions<TProjectData>
): Promise<PortableProjectBundleResult<TProjectData>> {
    function checkContinue(): void {
        if (options.shouldContinue?.() === false) {
            throw new Error('Portable project bundle read was superseded');
        }
    }

    const zip = await readRandomAccessZip(source, {
        checkContinue,
        maxArchiveBytes: Number.MAX_SAFE_INTEGER,
        maxEntryBytes: Number.MAX_SAFE_INTEGER,
    });
    if (!zip.entries.has('manifest.json')) {
        throw new Error('Portable project bundle is missing manifest.json');
    }
    const manifestBytes = await zip.readEntryBytes('manifest.json', { maxBytes: MAX_MANIFEST_BYTES, checkContinue });
    const manifest = parsePortableProjectManifest(JSON.parse(TEXT_DECODER.decode(manifestBytes)) as unknown);
    assertExactZipInventory(zip, manifest);

    const snapshotBytes = await readVerifiedEntry(zip, manifest.snapshot, MAX_SNAPSHOT_BYTES, checkContinue);
    const snapshotRaw: unknown = JSON.parse(TEXT_DECODER.decode(snapshotBytes));
    const snapshotVersion = checkProjectDataVersion(snapshotRaw);
    if (snapshotVersion.status === 'too-new') {
        throw createProjectVersionTooNewError(
            `Project version ${snapshotVersion.version} requires a newer version of Sourdaw`
        );
    }
    if (isRecord(snapshotRaw) && snapshotRaw.audioBuffers !== undefined) {
        throw new Error('Portable project snapshot must not carry embedded base64 audioBuffers');
    }
    const { data, expectedBufferIds, expectedOriginalHashes } = options.validateSnapshot(
        snapshotRaw,
        manifest.projectId
    );

    const describedBufferIds = new Set<string>(manifest.missingBufferIds);
    for (const asset of manifest.assets) {
        for (const bufferId of asset.bufferIds) {
            describedBufferIds.add(bufferId);
        }
    }
    assertExactCoverage(expectedBufferIds, describedBufferIds, 'audio buffer');

    const describedOriginalHashes = new Set<string>(manifest.unavailableOriginals);
    for (const orig of manifest.originalMedia) {
        describedOriginalHashes.add(orig.assetHash);
    }
    assertExactCoverage(expectedOriginalHashes, describedOriginalHashes, 'original media');

    let rootDocumentBytes: Uint8Array | null = null;
    if (manifest.document) {
        rootDocumentBytes = await readVerifiedEntry(zip, manifest.document, MAX_DOCUMENT_BYTES, checkContinue);
    }
    const decodedAudio = await decodeManifestAudioAssets(zip, manifest.assets, options, checkContinue);

    const originalMedia = new Map<string, Uint8Array>();
    const unresolvedReferenceOriginals: string[] = [];
    for (const orig of manifest.originalMedia) {
        checkContinue();
        if (orig.mode === 'reference') {
            unresolvedReferenceOriginals.push(orig.assetHash);
            continue;
        }
        originalMedia.set(orig.assetHash, await readVerifiedEntry(zip, orig, orig.byteLength, checkContinue));
    }

    return {
        manifest,
        data,
        rootDocumentBytes,
        ...decodedAudio,
        originalMedia,
        unresolvedReferenceOriginals,
        entryOrder: zip.entryOrder,
    };
}
