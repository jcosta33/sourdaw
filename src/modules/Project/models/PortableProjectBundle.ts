export const PORTABLE_BUNDLE_FORMAT = 'sourdaw-portable-v1';
/**
 * Current portable `.sourdaw` bundle manifest version.
 * Bump only when an older build would misread or harm the bundle, and keep
 * `format` (`sourdaw-portable-vN`) and `version` at the top level so older
 * builds can always read them.
 */
export const PORTABLE_BUNDLE_VERSION = 1;
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 256 * 1024 * 1024;

export type PortableAssetMode = 'embed' | 'reference';

export type PortableStoredFile = {
    path: string;
    contentHash: string;
    byteLength: number;
};

export type PortableMediaAsset = PortableStoredFile & {
    mode: PortableAssetMode;
    bufferIds: string[];
    sampleRate: number;
    numberOfChannels: number;
    length: number;
    freezeProjectIds?: Record<string, number>;
};

export type PortableOriginalMediaAsset = PortableStoredFile & {
    assetHash: string;
    mode: PortableAssetMode;
};

export type PortableProjectManifest = {
    format: typeof PORTABLE_BUNDLE_FORMAT;
    version: typeof PORTABLE_BUNDLE_VERSION;
    projectId: string;
    snapshot: PortableStoredFile;
    document?: PortableStoredFile;
    assets: PortableMediaAsset[];
    missingBufferIds: string[];
    originalMedia: PortableOriginalMediaAsset[];
    unavailableOriginals: string[];
};

export type PortableBundleByteSink = (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>;
