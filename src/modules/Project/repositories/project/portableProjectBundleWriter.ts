import {
    extractSha256Hex,
    formatContentAddressedWavPath,
    hashBytesSha256,
    isSha256Hash,
    createSha256Hasher,
} from '#/infra/archive/contentHash';
import { createCrc32 } from '#/infra/archive/crc32';
import { createStreamingStoreZipWriter } from '#/infra/archive/createStreamingStoreZipWriter';
import { streamFloat32Wav, type Float32PcmSliceSource } from '#/infra/archive/float32WavCodec';

import {
    MAX_DOCUMENT_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_SNAPSHOT_BYTES,
    PORTABLE_BUNDLE_FORMAT,
    PORTABLE_BUNDLE_VERSION,
    type PortableBundleByteSink,
    type PortableMediaAsset,
    type PortableOriginalMediaAsset,
    type PortableProjectManifest,
    type PortableStoredFile,
} from '../../models/PortableProjectBundle';
import { ProjectFileTooLargeError, type ProjectFileTooLargeErrorOptions } from '../../models/ProjectFileTooLargeError';

import type { ProjectData } from '../../models/ProjectData';

const ORIGINAL_MEDIA_WINDOW_BYTES = 256 * 1024;
const TEXT_ENCODER = new TextEncoder();

export type PortableAudioExportSource = Float32PcmSliceSource & {
    freezeProjectId?: number;
};

export type WritePortableProjectBundleInput = {
    projectId: string;
    snapshot: ProjectData;
    audioBuffers: Record<string, PortableAudioExportSource>;
    missingBufferIds: readonly string[];
    originalMedia: ReadonlyMap<string, Blob>;
    unavailableOriginals: readonly string[];
    rootDocumentBytes: Uint8Array | null;
    sink: PortableBundleByteSink;
    maxChunkBytes?: number;
    maxArchiveBytes?: number;
    checkContinue?: () => void;
};

async function measureBlob(
    blob: Blob,
    checkContinue?: () => void
): Promise<{ byteLength: number; crc32: number; sha256: string }> {
    const crc = createCrc32();
    const sha = createSha256Hasher();
    let offset = 0;
    while (offset < blob.size) {
        checkContinue?.();
        const end = Math.min(offset + ORIGINAL_MEDIA_WINDOW_BYTES, blob.size);
        const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
        if (bytes.byteLength !== end - offset) {
            throw new Error('Original media blob slice returned an unexpected length');
        }
        crc.update(bytes);
        sha.update(bytes);
        offset = end;
    }
    checkContinue?.();
    return { byteLength: offset, crc32: crc.digest(), sha256: sha.digest() };
}

async function streamBlobToZip(
    blob: Blob,
    write: (chunk: Uint8Array) => Promise<void>,
    expected: { byteLength: number; crc32: number; sha256: string },
    checkContinue?: () => void
): Promise<void> {
    const crc = createCrc32();
    const sha = createSha256Hasher();
    let offset = 0;
    while (offset < blob.size) {
        checkContinue?.();
        const end = Math.min(offset + ORIGINAL_MEDIA_WINDOW_BYTES, blob.size);
        const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
        if (bytes.byteLength !== end - offset) {
            throw new Error('Original media blob slice returned an unexpected length');
        }
        crc.update(bytes);
        sha.update(bytes);
        await write(bytes);
        offset = end;
    }
    if (offset !== expected.byteLength || crc.digest() !== expected.crc32 || sha.digest() !== expected.sha256) {
        throw new Error('Original media changed while streaming into portable bundle');
    }
}

async function writeSmallBytesEntry(
    zip: ReturnType<typeof createStreamingStoreZipWriter>,
    path: string,
    bytes: Uint8Array,
    checkContinue?: () => void
): Promise<PortableStoredFile> {
    checkContinue?.();
    const crc = createCrc32();
    crc.update(bytes);
    const contentHash = hashBytesSha256(bytes);
    await zip.beginEntry({ path, byteLength: bytes.byteLength, crc32: crc.digest() });
    await zip.write(bytes);
    await zip.endEntry();
    return { path, contentHash, byteLength: bytes.byteLength };
}

function stripEmbeddedAudioBuffers(snapshot: ProjectData): ProjectData {
    if (snapshot.audioBuffers === undefined) {
        return snapshot;
    }
    const { audioBuffers: _ignored, ...rest } = snapshot;
    return rest;
}

function mergeDuplicateAudioAsset(
    existing: PortableMediaAsset,
    bufferId: string,
    source: PortableAudioExportSource
): void {
    if (
        existing.sampleRate !== source.sampleRate ||
        existing.numberOfChannels !== source.numberOfChannels ||
        existing.length !== source.length
    ) {
        throw new Error(`Hash collision or format mismatch for audio buffer "${bufferId}"`);
    }
    existing.bufferIds.push(bufferId);
    if (source.freezeProjectId !== undefined) {
        existing.freezeProjectIds ??= {};
        existing.freezeProjectIds[bufferId] = source.freezeProjectId;
    }
}

async function writeAudioAssets(
    zip: ReturnType<typeof createStreamingStoreZipWriter>,
    audioBuffers: Record<string, PortableAudioExportSource>,
    checkContinue?: () => void
): Promise<PortableMediaAsset[]> {
    const assets: PortableMediaAsset[] = [];
    const assetsByHash = new Map<string, PortableMediaAsset>();

    for (const [bufferId, source] of Object.entries(audioBuffers)) {
        checkContinue?.();
        if (source.length === 0) {
            throw new Error(`Audio buffer "${bufferId}" has invalid length: ${String(source.length)}`);
        }
        const summary = await streamFloat32Wav(source, () => undefined, { checkContinue });
        const existing = assetsByHash.get(summary.sha256);
        if (existing) {
            mergeDuplicateAudioAsset(existing, bufferId, source);
            continue;
        }

        const path = formatContentAddressedWavPath('media', summary.sha256);
        await zip.beginEntry({ path, byteLength: summary.byteLength, crc32: summary.crc32 });
        const written = await streamFloat32Wav(source, (chunk) => zip.write(chunk), { checkContinue });
        if (
            written.byteLength !== summary.byteLength ||
            written.crc32 !== summary.crc32 ||
            written.sha256 !== summary.sha256
        ) {
            throw new Error(`Audio buffer "${bufferId}" changed while streaming into portable bundle`);
        }
        await zip.endEntry();

        const asset: PortableMediaAsset = {
            mode: 'embed',
            path,
            contentHash: summary.sha256,
            byteLength: summary.byteLength,
            bufferIds: [bufferId],
            sampleRate: source.sampleRate,
            numberOfChannels: source.numberOfChannels,
            length: source.length,
        };
        if (source.freezeProjectId !== undefined) {
            asset.freezeProjectIds = { [bufferId]: source.freezeProjectId };
        }
        assetsByHash.set(summary.sha256, asset);
        assets.push(asset);
    }

    return assets;
}

async function writeOriginalMediaAssets(
    zip: ReturnType<typeof createStreamingStoreZipWriter>,
    originalMedia: ReadonlyMap<string, Blob>,
    checkContinue?: () => void
): Promise<PortableOriginalMediaAsset[]> {
    const originalEntries: PortableOriginalMediaAsset[] = [];
    for (const [assetHash, blob] of originalMedia) {
        checkContinue?.();
        if (!isSha256Hash(assetHash)) {
            throw new Error(`Invalid original media hash: ${String(assetHash)}`);
        }
        const summary = await measureBlob(blob, checkContinue);
        if (summary.sha256 !== assetHash) {
            throw new Error(`Original media hash mismatch for ${assetHash}`);
        }
        const path = `originals/${extractSha256Hex(assetHash)}.bin`;
        await zip.beginEntry({ path, byteLength: summary.byteLength, crc32: summary.crc32 });
        await streamBlobToZip(blob, (chunk) => zip.write(chunk), summary, checkContinue);
        await zip.endEntry();
        originalEntries.push({
            mode: 'embed',
            assetHash,
            path,
            contentHash: summary.sha256,
            byteLength: summary.byteLength,
        });
    }
    return originalEntries;
}

function isArchiveLimitMessage(message: string): boolean {
    return (
        message === 'ZIP archive exceeds maximum supported size' ||
        message.startsWith('ZIP archive byte limit exceeds ') ||
        message.startsWith('ZIP entry exceeds uncompressed byte limit: ') ||
        message.includes('exceeds 32-bit ZIP limit')
    );
}

function classifySizeLimitError(error: unknown, maxArchiveBytes?: number): ProjectFileTooLargeError | null {
    if (error instanceof RangeError && /invalid string length/i.test(error.message)) {
        return new ProjectFileTooLargeError('Project export exceeds the maximum portable project file size', {
            cause: error,
            reason: 'project-metadata-limit',
        });
    }
    if (!(error instanceof Error)) {
        return null;
    }
    if (
        error.message.includes('exceeds 32-bit RIFF size limit') ||
        error.message.includes('WAV byte rate exceeds 32-bit limit')
    ) {
        return new ProjectFileTooLargeError('Project export exceeds the maximum portable project file size', {
            cause: error,
            reason: 'single-recording-wav-limit',
            limitBytes: 0xffffffff,
        });
    }
    if (error.message.startsWith('ZIP entry count exceeds ')) {
        return new ProjectFileTooLargeError('Project export exceeds the maximum portable project file size', {
            cause: error,
            reason: 'entry-count-limit',
        });
    }
    if (isArchiveLimitMessage(error.message)) {
        const options: ProjectFileTooLargeErrorOptions = {
            cause: error,
            reason: 'archive-limit',
        };
        if (maxArchiveBytes !== undefined) {
            options.limitBytes = maxArchiveBytes;
        }
        return new ProjectFileTooLargeError('Project export exceeds the maximum portable project file size', options);
    }
    return null;
}

export async function writePortableProjectBundle(
    input: WritePortableProjectBundleInput
): Promise<PortableProjectManifest> {
    try {
        return await writePortableProjectBundleBytes(input);
    } catch (error) {
        if (error instanceof ProjectFileTooLargeError) {
            throw error;
        }
        const classified = classifySizeLimitError(error, input.maxArchiveBytes);
        if (classified !== null) {
            throw classified;
        }
        throw error;
    }
}

function assertMetadataLimit(bytes: Uint8Array, maxBytes: number, label: string): void {
    if (bytes.byteLength > maxBytes) {
        throw new ProjectFileTooLargeError(`Portable project ${label} exceeds ${String(maxBytes)} bytes`, {
            reason: 'project-metadata-limit',
            limitBytes: maxBytes,
            actualBytes: bytes.byteLength,
        });
    }
}

async function writeHashedMetadataEntry(input: {
    zip: ReturnType<typeof createStreamingStoreZipWriter>;
    prefix: string;
    extension: string;
    bytes: Uint8Array;
    maxBytes: number;
    label: string;
    checkContinue?: () => void;
}): Promise<PortableStoredFile> {
    const { zip, prefix, extension, bytes, maxBytes, label, checkContinue } = input;
    assertMetadataLimit(bytes, maxBytes, label);
    const hash = hashBytesSha256(bytes);
    const path = `${prefix}.${extractSha256Hex(hash)}.${extension}`;
    return writeSmallBytesEntry(zip, path, bytes, checkContinue);
}

async function writeManifestCommitEntry(
    zip: ReturnType<typeof createStreamingStoreZipWriter>,
    manifest: PortableProjectManifest
): Promise<void> {
    // The manifest is written last as the bundle commit point.
    const manifestBytes = TEXT_ENCODER.encode(JSON.stringify(manifest));
    assertMetadataLimit(manifestBytes, MAX_MANIFEST_BYTES, 'manifest');
    const manifestCrc = createCrc32();
    manifestCrc.update(manifestBytes);
    await zip.beginEntry({ path: 'manifest.json', byteLength: manifestBytes.byteLength, crc32: manifestCrc.digest() });
    await zip.write(manifestBytes);
    await zip.endEntry();
}

async function writePortableProjectBundleBytes(
    input: WritePortableProjectBundleInput
): Promise<PortableProjectManifest> {
    const {
        projectId,
        snapshot,
        audioBuffers,
        missingBufferIds,
        originalMedia,
        unavailableOriginals,
        rootDocumentBytes,
        sink,
        maxChunkBytes,
        maxArchiveBytes,
        checkContinue,
    } = input;
    if (!projectId) {
        throw new Error('Portable project export requires a non-empty projectId');
    }

    const zip = createStreamingStoreZipWriter({
        sink,
        maxChunkBytes,
        maxArchiveBytes: maxArchiveBytes ?? Number.MAX_SAFE_INTEGER,
        maxEntryBytes: Number.MAX_SAFE_INTEGER,
        checkContinue,
    });
    const assets = await writeAudioAssets(zip, audioBuffers, checkContinue);
    const originalEntries = await writeOriginalMediaAssets(zip, originalMedia, checkContinue);

    let documentFile: PortableStoredFile | undefined;
    if (rootDocumentBytes !== null) {
        documentFile = await writeHashedMetadataEntry({
            zip,
            prefix: 'document',
            extension: 'automerge',
            bytes: rootDocumentBytes,
            maxBytes: MAX_DOCUMENT_BYTES,
            label: 'document',
            checkContinue,
        });
    }

    const snapshotBytes = TEXT_ENCODER.encode(JSON.stringify(stripEmbeddedAudioBuffers(snapshot)));
    const snapshotFile = await writeHashedMetadataEntry({
        zip,
        prefix: 'snapshot',
        extension: 'json',
        bytes: snapshotBytes,
        maxBytes: MAX_SNAPSHOT_BYTES,
        label: 'snapshot',
        checkContinue,
    });

    const manifest: PortableProjectManifest = {
        format: PORTABLE_BUNDLE_FORMAT,
        version: PORTABLE_BUNDLE_VERSION,
        projectId,
        snapshot: snapshotFile,
        assets,
        missingBufferIds: [...missingBufferIds],
        originalMedia: originalEntries,
        unavailableOriginals: [...unavailableOriginals],
    };
    if (documentFile !== undefined) {
        manifest.document = documentFile;
    }

    await writeManifestCommitEntry(zip, manifest);
    await zip.finish();
    return manifest;
}
