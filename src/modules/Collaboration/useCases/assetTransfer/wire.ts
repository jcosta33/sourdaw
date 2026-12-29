import { bytesToBase64 } from '#/utils/base64';

import { ASSET_CHUNK_INTEGRITY_VERSION } from '../../models/AssetTransferResume';
import {
    ASSET_REQUEST_MAX_ATTEMPTS,
    MAX_ASSET_CHUNK_SIZE,
    MAX_ASSET_MIME_LEN,
    MAX_ASSET_NAME_LEN,
    MAX_ASSET_SIZE,
    MIN_ASSET_CHUNK_SIZE,
} from '../../models/CollaborationTypes';

export type AssetManifest = {
    hash: string;
    size: number;
    chunkSize: number;
    chunkCount: number;
    name: string;
    mime: string;
    integrityVersion?: typeof ASSET_CHUNK_INTEGRITY_VERSION;
};

type AttemptToken = { attemptToken?: string };

export type AssetControlMessage = (
    | { type: 'asset.request'; hash: string; missingChunks: number[]; integrityVersion?: 1; repairSequence?: number }
    | { type: 'asset.manifest'; manifest: AssetManifest }
    | { type: 'asset.chunk'; hash: string; index: number; data: string; digest?: string; repairSequence?: number }
) &
    AttemptToken;

export type AssetControlEnvelope = {
    attemptToken?: string;
    integrityVersion?: typeof ASSET_CHUNK_INTEGRITY_VERSION;
    repairSequence?: number;
};

/** Message text for a caught unknown, without laundering it through a cast. */
function describeError(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

/**
 * Encoded length of `byteLength` bytes of base64: four characters per
 * three-byte group, the last group padded. Exact, so it bounds a chunk payload
 * before decoding without refusing any legally-sized one.
 */
function base64LengthFor(byteLength: number): number {
    return 4 * Math.ceil(byteLength / 3);
}

/**
 * Collect the chunk indices a requester actually asked for, bounded as they are
 * read.
 *
 * The input is remote and its length is only bounded by the CRDT channel's
 * reassembly ceiling — tens of millions of elements. Retention is therefore
 * capped at `chunkCount` entries regardless of input length, and the pass stops
 * as soon as the whole asset is covered.
 */
function boundedChunkIndices(requested: readonly unknown[], chunkCount: number): number[] {
    const selected = new Set<number>();
    for (const value of requested) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= chunkCount) {
            continue;
        }
        selected.add(value);
        if (selected.size === chunkCount) {
            break;
        }
    }
    return [...selected];
}

/**
 * Whether a remote-supplied `missingChunks` field is a list worth reading. Its
 * elements stay `unknown`: they are validated one at a time in
 * {@link boundedChunkIndices}, never trusted in bulk.
 */
function isNonEmptyIndexList(value: unknown): value is readonly unknown[] {
    return Array.isArray(value) && value.length > 0;
}

/**
 * Validate a manifest's declared dimensions before committing to a transfer.
 *
 * The manifest is attacker-controlled: every later chunk is bounds-checked
 * against `chunkCount` and `chunkSize`, so an inconsistent or unbounded
 * manifest is itself a memory-DoS vector. Reject anything non-integral,
 * negative, mutually inconsistent, outside the accepted chunk-size range, or
 * over the hard size ceiling — plus any metadata string a sender could inflate,
 * since the name is retained with the assembled asset.
 */
function isManifestSane(manifest: unknown): manifest is AssetManifest {
    if (!isRecord(manifest) || typeof manifest.hash !== 'string') {
        return false;
    }
    if ('integrityVersion' in manifest && manifest.integrityVersion !== ASSET_CHUNK_INTEGRITY_VERSION) {
        return false;
    }
    return hasValidManifestFields(manifest);
}

function hasValidManifestFields(manifest: Record<string, unknown>): boolean {
    const { size, chunkSize, chunkCount, name, mime } = manifest;
    if (typeof size !== 'number' || typeof chunkSize !== 'number' || typeof chunkCount !== 'number') {
        return false;
    }
    if (typeof name !== 'string' || name.length > MAX_ASSET_NAME_LEN) {
        return false;
    }
    if (typeof mime !== 'string' || mime.length > MAX_ASSET_MIME_LEN) {
        return false;
    }
    if (!isValidManifestSize(size)) {
        return false;
    }
    if (!isValidManifestChunkSize(chunkSize)) {
        return false;
    }
    return isValidManifestChunkCount(chunkCount, size, chunkSize);
}

function isValidManifestSize(size: number): boolean {
    // Size 0 is refused rather than accepted: a zero-byte asset yields
    // `chunkCount: 0`, and completion is only ever evaluated when a chunk lands,
    // so such a transfer could not finish — it would occupy a slot until the
    // stall deadline and then abort. No sender this app runs mints one.
    return Number.isInteger(size) && size > 0 && size <= MAX_ASSET_SIZE;
}

function isValidManifestChunkSize(chunkSize: number): boolean {
    // Bounded from both ends: the ceiling stops one chunk from claiming the
    // whole byte budget, and the floor stops a `chunkSize: 1` manifest from
    // declaring one Map+Set slot per byte of an otherwise legal size.
    return Number.isInteger(chunkSize) && chunkSize >= MIN_ASSET_CHUNK_SIZE && chunkSize <= MAX_ASSET_CHUNK_SIZE;
}

function isValidManifestChunkCount(chunkCount: number, size: number, chunkSize: number): boolean {
    if (!Number.isInteger(chunkCount) || chunkCount < 1) {
        return false;
    }
    // chunkCount must be exactly the number of chunkSize-sized pieces that
    // cover `size`, so a manifest can't declare more chunks than its size needs.
    return chunkCount === Math.ceil(size / chunkSize);
}

/** Hash a blob using SHA-256 (browser-native). BLAKE3 can be added via wasm. */
async function hashBlob(blob: Blob): Promise<string> {
    const buffer = await blob.arrayBuffer();
    return hashBytes(new Uint8Array(buffer));
}

async function hashBytes(data: Uint8Array): Promise<string> {
    const bytes = new Uint8Array(data.byteLength);
    bytes.set(data);
    const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return `sha256:${hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function isChunkDigest(value: unknown): value is string {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
    return bytesToBase64(new Uint8Array(buffer));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAttemptToken(value: unknown): value is string {
    return (
        typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
    );
}

function sameGeometry(previous: AssetManifest, current: AssetManifest): boolean {
    return (
        previous.hash === current.hash &&
        previous.size === current.size &&
        previous.chunkSize === current.chunkSize &&
        previous.chunkCount === current.chunkCount &&
        previous.integrityVersion === current.integrityVersion
    );
}

function readControlEnvelope(data: Record<string, unknown>): AssetControlEnvelope | undefined {
    const attemptToken = readAttemptToken(data);
    if (attemptToken === null) {
        return undefined;
    }
    const integrityVersion = readIntegrityVersion(data.integrityVersion);
    const repairSequence = readRepairSequence(data.repairSequence);
    if (!repairSequence.valid) {
        return undefined;
    }
    return { attemptToken, integrityVersion, repairSequence: repairSequence.value };
}

function readAttemptToken(data: Record<string, unknown>): string | undefined | null {
    if (!('attemptToken' in data)) {
        return undefined;
    }
    const value = data.attemptToken;
    if (isAttemptToken(value)) {
        return value;
    }
    return null;
}

function readIntegrityVersion(value: unknown): typeof ASSET_CHUNK_INTEGRITY_VERSION | undefined {
    if (value === ASSET_CHUNK_INTEGRITY_VERSION) {
        return ASSET_CHUNK_INTEGRITY_VERSION;
    }
    return undefined;
}

type RepairSequenceRead = { valid: false } | { valid: true; value: number | undefined };

function readRepairSequence(value: unknown): RepairSequenceRead {
    if (value === undefined) {
        return { valid: true, value: undefined };
    }
    if (!Number.isInteger(value) || typeof value !== 'number' || value < 1 || value > ASSET_REQUEST_MAX_ATTEMPTS) {
        return { valid: false };
    }
    return { valid: true, value };
}

export const assetTransferWire = Object.freeze({
    describeError,
    base64LengthFor,
    boundedChunkIndices,
    isNonEmptyIndexList,
    isManifestSane,
    hashBlob,
    hashBytes,
    isChunkDigest,
    arrayBufferToBase64,
    isRecord,
    isAttemptToken,
    sameGeometry,
    readControlEnvelope,
});
