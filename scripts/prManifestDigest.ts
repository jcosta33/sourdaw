import { createHash } from 'node:crypto';

import { canonicalJson, isJsonValue } from './canonicalRecord.ts';

/** SHA-256 over a JSON manifest's key-sorted, whitespace-free content. */
export function manifestDigest(content: unknown): string {
    if (!isJsonValue(content)) {
        throw new Error('Manifest content must be JSON-serializable');
    }
    return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

/** Whether `digest` is the SHA-256 of the manifest content with its `digest` member removed. */
export function manifestDigestMatches(manifest: Record<string, unknown>): boolean {
    const digest = manifest.digest;
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) {
        return false;
    }
    const content = Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'digest'));
    try {
        return manifestDigest(content) === digest;
    } catch {
        return false;
    }
}
