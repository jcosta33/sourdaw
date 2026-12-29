import { createHash } from 'node:crypto';
import {
    closeSync,
    openSync,
    readSync,
    writeFileSync,
} from 'node:fs';

import { HASH_CHUNK_BYTES, type JsonRecord } from './contracts.ts';

export function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sameValue(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

export function sha256Bytes(value: Buffer): string {
    return createHash('sha256').update(value).digest('hex');
}

export function sha256File(path: string): string {
    const descriptor = openSync(path, 'r');
    try {
        const hash = createHash('sha256');
        const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
        let position = 0;
        let bytesRead: number;
        do {
            bytesRead = readSync(descriptor, chunk, 0, chunk.length, position);
            if (bytesRead > 0) {
                hash.update(chunk.subarray(0, bytesRead));
                position += bytesRead;
            }
        } while (bytesRead > 0);
        return hash.digest('hex');
    } finally {
        closeSync(descriptor);
    }
}

export function gitObjectId(type: 'commit', value: Buffer): string {
    return createHash('sha1').update(`${type} ${value.length}\0`).update(value).digest('hex');
}

export function writeJson(path: string, value: unknown): void {
    writeFileSync(path, `${JSON.stringify(value, null, 4)}\n`);
}
