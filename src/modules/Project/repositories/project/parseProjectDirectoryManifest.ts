import { createProjectVersionTooNewError } from '../../models/ProjectVersionError';

import { fileNameForHash } from './fileNameForHash';
import { type ProjectMediaFile } from './projectOriginalMedia';

/**
 * Current project directory manifest format identifier.
 * Bump only when an older build would misread or harm the directory layout,
 * and keep `format` (`sourdaw-project-directory-vN`) at the top level so
 * older builds can always read it.
 */
export const PROJECT_DIRECTORY_FORMAT = 'sourdaw-project-directory-v1';
const DIRECTORY_FORMAT_VERSION_PATTERN = /^sourdaw-project-directory-v(\d+)$/;

export type StoredFile = { path: string; sha256: string; byteLength: number };

export type ProjectPcmBuffer = {
    bufferId: string;
    sampleRate: number;
    channels: StoredFile[];
    freezeProjectId?: number;
};

export type ProjectDirectoryManifest = {
    format: typeof PROJECT_DIRECTORY_FORMAT;
    projectId: string;
    generation: string;
    document: StoredFile;
    snapshot: StoredFile;
    branches?: StoredFile;
    media: ProjectMediaFile[];
    unavailableOriginals: string[];
    pcm: ProjectPcmBuffer[];
};

function isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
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

function isValidFreezeProjectId(value: unknown): boolean {
    return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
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
        isValidFreezeProjectId(entry.freezeProjectId)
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

function assertSupportedDirectoryFormat(format: unknown): void {
    if (typeof format !== 'string') {
        return;
    }
    const formatMatch = DIRECTORY_FORMAT_VERSION_PATTERN.exec(format);
    if (formatMatch && Number(formatMatch[1]) > 1) {
        throw createProjectVersionTooNewError(`Project directory format ${format} requires a newer version of Sourdaw`);
    }
}

function hasValidManifestEnvelope(
    manifest: Record<string, unknown>,
    projectId: string
): manifest is Record<string, unknown> & {
    generation: string;
    document: StoredFile;
    snapshot: StoredFile;
    media: unknown[];
    unavailableOriginals: unknown[];
    pcm: unknown[];
} {
    return (
        manifest.format === PROJECT_DIRECTORY_FORMAT &&
        manifest.projectId === projectId &&
        typeof manifest.generation === 'string' &&
        /^[a-f0-9-]{36}$/.test(manifest.generation) &&
        isStoredFile(manifest.document) &&
        isStoredFile(manifest.snapshot) &&
        Array.isArray(manifest.media) &&
        Array.isArray(manifest.unavailableOriginals) &&
        Array.isArray(manifest.pcm)
    );
}

export function parseProjectDirectoryManifest(value: unknown, projectId: string): ProjectDirectoryManifest {
    if (typeof value !== 'object' || value === null) {
        throw new Error('Project manifest is not an object');
    }
    const manifest = value as Record<string, unknown>;
    assertSupportedDirectoryFormat(manifest.format);
    if (!hasValidManifestEnvelope(manifest, projectId)) {
        throw new Error('Project manifest has an unsupported shape');
    }
    const { document, snapshot } = manifest;
    if (
        document.path !== fileNameForHash('document', document.sha256, 'sdaw') ||
        snapshot.path !== fileNameForHash('snapshot', snapshot.sha256, 'json')
    ) {
        throw new Error('Project manifest names an invalid document');
    }
    let branches: StoredFile | undefined;
    if (manifest.branches !== undefined) {
        if (
            !isStoredFile(manifest.branches) ||
            manifest.branches.path !== fileNameForHash('branches', manifest.branches.sha256, 'json')
        ) {
            throw new Error('Project manifest names an invalid branch list');
        }
        branches = manifest.branches;
    }
    const media = parseMedia(manifest.media);
    const unavailableOriginals = parseUnavailableOriginals(manifest.unavailableOriginals, media);
    const pcm = parsePcm(manifest.pcm);
    const result: ProjectDirectoryManifest = {
        format: PROJECT_DIRECTORY_FORMAT,
        projectId,
        generation: manifest.generation,
        document,
        snapshot,
        media,
        unavailableOriginals,
        pcm,
    };
    if (branches !== undefined) {
        result.branches = branches;
    }
    return result;
}
