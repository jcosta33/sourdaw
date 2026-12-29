import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const SHA256_PREFIX = 'sha256:';
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const SHA256_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;

export type ContentAddressedWavDir = 'media' | 'audio';

export type IncrementalSha256Hasher = {
    update: (bytes: Uint8Array) => void;
    digest: () => string;
};

export function createSha256Hasher(): IncrementalSha256Hasher {
    const hasher = sha256.create();
    return {
        update(bytes: Uint8Array): void {
            hasher.update(bytes);
        },
        digest(): string {
            return `${SHA256_PREFIX}${bytesToHex(hasher.digest())}`;
        },
    };
}

export function hashBytesSha256(bytes: Uint8Array): string {
    return `${SHA256_PREFIX}${bytesToHex(sha256(bytes))}`;
}

export function isSha256Hash(value: unknown): value is string {
    return typeof value === 'string' && SHA256_HASH_PATTERN.test(value);
}

export function extractSha256Hex(hash: string): string {
    if (!isSha256Hash(hash)) {
        throw new Error(`Invalid canonical SHA-256 hash: ${String(hash)}`);
    }
    return hash.slice(SHA256_PREFIX.length);
}

export function formatContentAddressedWavPath(dir: ContentAddressedWavDir, hash: string): string {
    return `${dir}/${extractSha256Hex(hash)}.wav`;
}

export function parseContentAddressedWavHash(path: string, dir: ContentAddressedWavDir): string | null {
    const prefix = `${dir}/`;
    const suffix = '.wav';
    if (!path.startsWith(prefix) || !path.endsWith(suffix)) {
        return null;
    }
    const hex = path.slice(prefix.length, path.length - suffix.length);
    if (!SHA256_HEX_PATTERN.test(hex)) {
        return null;
    }
    return `${SHA256_PREFIX}${hex}`;
}
