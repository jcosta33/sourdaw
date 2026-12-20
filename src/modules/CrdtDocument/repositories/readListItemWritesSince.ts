import { type Heads, type ObjID, decodeChange, getChanges, getObjectId, hasHeads, view } from '@automerge/automerge';

import { type DocId } from '../models/CrdtDocumentTypes';
import { type ListItemWritesSince } from '../models/ListItemWritesSince';

import { automergeRepository } from './automergeRepository';

type DocumentRecord = Record<string, unknown>;

function isDocumentRecord(value: unknown): value is DocumentRecord {
    return typeof value === 'object' && value !== null;
}

function findListItemById(doc: unknown, listPath: readonly string[], itemId: string): DocumentRecord | undefined {
    let list: unknown = doc;
    for (const key of listPath) {
        list = isDocumentRecord(list) ? list[key] : undefined;
    }
    if (!Array.isArray(list)) {
        return undefined;
    }
    return list.find((item): item is DocumentRecord => isDocumentRecord(item) && item.id === itemId);
}

/** Maps every document object at or below `value` to its path. Scalars carry no object id. */
function collectObjectPaths(value: unknown, path: string[], into: Map<ObjID, string[]>): void {
    if (!isDocumentRecord(value)) {
        return;
    }
    const objectId = getObjectId(value);
    if (!objectId) {
        return;
    }
    into.set(objectId, path);
    for (const [key, child] of Object.entries(value)) {
        collectObjectPaths(child, [...path, key], into);
    }
}

/**
 * The keys written since `heads` to the item whose `id` is `itemId` in the list at `listPath`,
 * limited to `keys` and everything nested under them. The item is found by id at `heads` and in
 * the live document, so a list edit elsewhere never shifts it. Writes are read from the changes
 * themselves, so a write whose value equals the earlier one still counts.
 */
export function readListItemWritesSince(
    docId: DocId,
    {
        heads,
        listPath,
        itemId,
        keys,
    }: { heads: Heads; listPath: readonly string[]; itemId: string; keys: readonly string[] }
): ListItemWritesSince {
    const doc = automergeRepository.getDoc(docId);
    if (!doc) {
        return { status: 'absent' };
    }
    if (!hasHeads(doc, heads)) {
        return { status: 'unknown' };
    }
    const earlier = view(doc, heads);
    const earlierItem = findListItemById(earlier, listPath, itemId);
    const liveItem = findListItemById(doc, listPath, itemId);
    if (!earlierItem || !liveItem) {
        return { status: 'absent' };
    }
    const itemObjectId = getObjectId(liveItem);
    if (!itemObjectId || getObjectId(earlierItem) !== itemObjectId) {
        return { status: 'reinserted' };
    }
    // A nested map replaced since `heads` is written through the item's key; writes inside the
    // replaced map land on its old or its new object, so both are mapped back to their key.
    const pathsByObjectId = new Map<ObjID, string[]>();
    for (const key of keys) {
        collectObjectPaths(earlierItem[key], [key], pathsByObjectId);
        collectObjectPaths(liveItem[key], [key], pathsByObjectId);
    }
    const writtenPaths = getChanges(earlier, doc)
        .flatMap((encoded) => decodeChange(encoded).ops)
        .flatMap((op) => {
            if (op.obj === itemObjectId) {
                return keys.includes(op.key) ? [[op.key]] : [];
            }
            const objectPath = pathsByObjectId.get(op.obj);
            return objectPath ? [[...objectPath, op.key]] : [];
        });
    return { status: 'present', writtenPaths };
}
