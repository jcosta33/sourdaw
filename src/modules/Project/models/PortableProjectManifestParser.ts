import { isSha256Hash } from '#/infra/archive/contentHash';
import { computeFloat32WavByteLength } from '#/infra/archive/float32WavCodec';

import {
    PORTABLE_BUNDLE_FORMAT,
    PORTABLE_BUNDLE_VERSION,
    type PortableAssetMode,
    type PortableMediaAsset,
    type PortableOriginalMediaAsset,
    type PortableProjectManifest,
    type PortableStoredFile,
} from './PortableProjectBundle';
import { createProjectVersionTooNewError } from './ProjectVersionError';

const PORTABLE_FORMAT_VERSION_PATTERN = /^sourdaw-portable-v(\d+)$/;

const SNAPSHOT_PATH_PATTERN = /^snapshot\.([a-f0-9]{64})\.json$/;
const DOCUMENT_PATH_PATTERN = /^document\.([a-f0-9]{64})\.automerge$/;
const MEDIA_PATH_PATTERN = /^media\/([a-f0-9]{64})\.wav$/;
const ORIGINAL_PATH_PATTERN = /^originals\/([a-f0-9]{64})\.bin$/;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAssetMode(value: unknown): value is PortableAssetMode {
    return value === 'embed' || value === 'reference';
}

function parseStoredFile(value: unknown, pathPattern: RegExp, label: string, allowEmpty = false): PortableStoredFile {
    if (!isRecord(value)) {
        throw new Error(`Invalid portable manifest ${label}`);
    }
    const { path, contentHash, byteLength } = value;
    if (typeof path !== 'string' || !isSha256Hash(contentHash)) {
        throw new Error(`Invalid portable manifest ${label} descriptor`);
    }
    const match = pathPattern.exec(path);
    if (!match || `sha256:${match[1] ?? ''}` !== String(contentHash)) {
        throw new Error(`Portable manifest ${label} path does not match its content hash: ${path}`);
    }
    if (
        typeof byteLength !== 'number' ||
        !Number.isSafeInteger(byteLength) ||
        (allowEmpty ? byteLength < 0 : byteLength <= 0)
    ) {
        throw new Error(`Invalid portable manifest ${label} byteLength: ${String(byteLength)}`);
    }
    return { path, contentHash, byteLength };
}

function parseFreezeProjectIds(value: unknown, bufferIdSet: ReadonlySet<string>): Record<string, number> | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!isRecord(value)) {
        throw new Error('Invalid portable manifest freezeProjectIds');
    }
    const parsed: Record<string, number> = {};
    for (const [id, owner] of Object.entries(value)) {
        if (FORBIDDEN_RECORD_KEYS.has(id) || !bufferIdSet.has(id)) {
            throw new Error(`Portable manifest freezeProjectIds references unknown or invalid bufferId: ${id}`);
        }
        if (typeof owner !== 'number' || !Number.isSafeInteger(owner) || owner < 0) {
            throw new Error(`Invalid freezeProjectId for buffer "${id}"`);
        }
        Object.defineProperty(parsed, id, {
            value: owner,
            enumerable: true,
            configurable: true,
            writable: true,
        });
    }
    return parsed;
}

function parseAssetDimensions(
    value: Record<string, unknown>,
    stored: PortableStoredFile
): { sampleRate: number; numberOfChannels: number; length: number } {
    const { sampleRate, numberOfChannels, length } = value;
    if (typeof sampleRate !== 'number' || !Number.isInteger(sampleRate) || sampleRate <= 0) {
        throw new Error(`Invalid portable manifest sampleRate: ${String(sampleRate)}`);
    }
    if (typeof numberOfChannels !== 'number' || !Number.isInteger(numberOfChannels) || numberOfChannels < 1) {
        throw new Error(`Invalid portable manifest numberOfChannels: ${String(numberOfChannels)}`);
    }
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0) {
        throw new Error(`Invalid portable manifest length: ${String(length)}`);
    }
    if (computeFloat32WavByteLength(numberOfChannels, length) !== stored.byteLength) {
        throw new Error(`Portable manifest asset byteLength disagrees with WAV dimensions: ${stored.path}`);
    }
    return { sampleRate, numberOfChannels, length };
}

function parseAssetBufferIds(
    bufferIds: unknown,
    path: string,
    seenBufferIds: Set<string>
): { parsedBufferIds: string[]; localIds: Set<string> } {
    if (!Array.isArray(bufferIds) || bufferIds.length === 0) {
        throw new Error(`Portable manifest asset "${path}" must declare at least one bufferId`);
    }
    const parsedBufferIds: string[] = [];
    const localIds = new Set<string>();
    for (const bufferId of bufferIds) {
        if (
            typeof bufferId !== 'string' ||
            bufferId.length === 0 ||
            FORBIDDEN_RECORD_KEYS.has(bufferId) ||
            seenBufferIds.has(bufferId)
        ) {
            throw new Error(`Invalid or duplicate portable manifest bufferId: ${String(bufferId)}`);
        }
        seenBufferIds.add(bufferId);
        localIds.add(bufferId);
        parsedBufferIds.push(bufferId);
    }
    return { parsedBufferIds, localIds };
}

function parseMediaAsset(value: unknown, seenHashes: Set<string>, seenBufferIds: Set<string>): PortableMediaAsset {
    if (!isRecord(value)) {
        throw new Error('Invalid portable manifest asset entry');
    }
    if (!isAssetMode(value.mode)) {
        throw new Error(`Invalid portable manifest asset mode: ${String(value.mode)}`);
    }
    const stored = parseStoredFile(value, MEDIA_PATH_PATTERN, 'asset');
    if (seenHashes.has(stored.contentHash)) {
        throw new Error(`Duplicate portable manifest asset hash: ${stored.contentHash}`);
    }
    seenHashes.add(stored.contentHash);

    const { sampleRate, numberOfChannels, length } = parseAssetDimensions(value, stored);
    const { parsedBufferIds, localIds } = parseAssetBufferIds(value.bufferIds, stored.path, seenBufferIds);

    const asset: PortableMediaAsset = {
        mode: value.mode,
        path: stored.path,
        contentHash: stored.contentHash,
        byteLength: stored.byteLength,
        bufferIds: parsedBufferIds,
        sampleRate,
        numberOfChannels,
        length,
    };
    const freezeProjectIds = parseFreezeProjectIds(value.freezeProjectIds, localIds);
    if (freezeProjectIds !== undefined) {
        asset.freezeProjectIds = freezeProjectIds;
    }
    return asset;
}

function parseOriginalMediaAsset(value: unknown, seenOriginalHashes: Set<string>): PortableOriginalMediaAsset {
    if (!isRecord(value)) {
        throw new Error('Invalid portable manifest originalMedia entry');
    }
    if (!isAssetMode(value.mode)) {
        throw new Error(`Invalid portable manifest originalMedia mode: ${String(value.mode)}`);
    }
    const stored = parseStoredFile(value, ORIGINAL_PATH_PATTERN, 'originalMedia', true);
    if (!isSha256Hash(value.assetHash) || value.assetHash !== stored.contentHash) {
        throw new Error(`Portable manifest originalMedia assetHash disagrees with contentHash: ${stored.path}`);
    }
    if (seenOriginalHashes.has(value.assetHash)) {
        throw new Error(`Duplicate portable manifest originalMedia hash: ${value.assetHash}`);
    }
    seenOriginalHashes.add(value.assetHash);
    return {
        mode: value.mode,
        assetHash: value.assetHash,
        path: stored.path,
        contentHash: stored.contentHash,
        byteLength: stored.byteLength,
    };
}

function parseMissingBufferIds(rawIds: readonly unknown[], seenBufferIds: Set<string>): string[] {
    const missingBufferIds: string[] = [];
    for (const id of rawIds) {
        if (typeof id !== 'string' || id.length === 0 || seenBufferIds.has(id)) {
            throw new Error(`Invalid or duplicate missingBufferId in manifest: ${String(id)}`);
        }
        seenBufferIds.add(id);
        missingBufferIds.push(id);
    }
    return missingBufferIds;
}

function parseUnavailableOriginals(rawHashes: readonly unknown[], seenOriginalHashes: Set<string>): string[] {
    const unavailableOriginals: string[] = [];
    for (const hash of rawHashes) {
        if (!isSha256Hash(hash) || seenOriginalHashes.has(hash)) {
            throw new Error(`Invalid or duplicate unavailableOriginal hash in manifest: ${String(hash)}`);
        }
        seenOriginalHashes.add(hash);
        unavailableOriginals.push(hash);
    }
    return unavailableOriginals;
}

function assertSupportedManifestVersion(raw: Record<string, unknown>): void {
    if (typeof raw.format === 'string') {
        const formatMatch = PORTABLE_FORMAT_VERSION_PATTERN.exec(raw.format);
        if (formatMatch && Number(formatMatch[1]) > 1) {
            throw createProjectVersionTooNewError(
                `Portable project format ${raw.format} requires a newer version of Sourdaw`
            );
        }
    }
    if (
        raw.format === PORTABLE_BUNDLE_FORMAT &&
        typeof raw.version === 'number' &&
        Number.isInteger(raw.version) &&
        raw.version > PORTABLE_BUNDLE_VERSION
    ) {
        throw createProjectVersionTooNewError(
            `Portable project manifest version ${raw.version} requires a newer version of Sourdaw`
        );
    }
}

function assertManifestEnvelope(raw: unknown): { envelope: Record<string, unknown>; projectId: string } {
    if (!isRecord(raw)) {
        throw new Error('Portable project manifest must be an object');
    }
    assertSupportedManifestVersion(raw);
    if (raw.format !== PORTABLE_BUNDLE_FORMAT || raw.version !== PORTABLE_BUNDLE_VERSION) {
        throw new Error(`Unsupported portable project format: ${String(raw.format)} v${String(raw.version)}`);
    }
    if (typeof raw.projectId !== 'string' || raw.projectId.length === 0) {
        throw new TypeError('Portable project manifest is missing projectId');
    }
    return { envelope: raw, projectId: raw.projectId };
}

export function parsePortableProjectManifest(raw: unknown): PortableProjectManifest {
    const { envelope, projectId } = assertManifestEnvelope(raw);
    const snapshot = parseStoredFile(envelope.snapshot, SNAPSHOT_PATH_PATTERN, 'snapshot');
    let document: PortableStoredFile | undefined;
    if (envelope.document !== undefined) {
        document = parseStoredFile(envelope.document, DOCUMENT_PATH_PATTERN, 'document', true);
    }

    if (!Array.isArray(envelope.assets) || !Array.isArray(envelope.missingBufferIds)) {
        throw new TypeError('Portable project manifest is missing assets or missingBufferIds');
    }
    if (!Array.isArray(envelope.originalMedia) || !Array.isArray(envelope.unavailableOriginals)) {
        throw new TypeError('Portable project manifest is missing originalMedia or unavailableOriginals');
    }

    const seenAssetHashes = new Set<string>();
    const seenBufferIds = new Set<string>();
    const assets = envelope.assets.map((entry) => parseMediaAsset(entry, seenAssetHashes, seenBufferIds));
    const missingBufferIds = parseMissingBufferIds(envelope.missingBufferIds, seenBufferIds);

    const seenOriginalHashes = new Set<string>();
    const originalMedia = envelope.originalMedia.map((entry) => parseOriginalMediaAsset(entry, seenOriginalHashes));
    const unavailableOriginals = parseUnavailableOriginals(envelope.unavailableOriginals, seenOriginalHashes);

    const manifest: PortableProjectManifest = {
        format: PORTABLE_BUNDLE_FORMAT,
        version: PORTABLE_BUNDLE_VERSION,
        projectId,
        snapshot,
        assets,
        missingBufferIds,
        originalMedia,
        unavailableOriginals,
    };
    if (document !== undefined) {
        manifest.document = document;
    }
    return manifest;
}
