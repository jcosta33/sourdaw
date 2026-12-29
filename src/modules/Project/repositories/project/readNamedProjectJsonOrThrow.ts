import { storageSupport } from './storageSupport';

/** Null means nothing is stored under the key. A read that fails rejects. */
export function readNamedProjectJsonOrThrow(key: string): Promise<string | null> {
    return storageSupport.readIndexedDbOrThrow(key);
}
