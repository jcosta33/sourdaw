import { type Doc, load, save } from '@automerge/automerge';

import { DOC_PREFIX_ROOT, type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { INCREMENTAL_KEY_SEPARATOR, getPersistedBaseDocId } from '../models/UnreadableStoredDocument';

import { compareIncrementalKeys } from './crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from './crdtPersistence/concatPersistenceBytes';

type AnyDoc = Record<string, unknown>;

export type ParsedCrdtBundle = {
    readonly documents: Map<DocId, Doc<AnyDoc>>;
    readonly rootId: DocId;
    readonly unreadableDocIds: readonly DocId[];
};

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

/** Parse fallback for loadAll when the CRDT worker is unavailable. */
export function parseCrdtBundleSync(
    bundle: DocumentBundle,
    options: { allowUnreadableNonRoot?: boolean } = {}
): ParsedCrdtBundle {
    const allowUnreadableNonRoot = options.allowUnreadableNonRoot === true;
    const baseDocs = new Map<DocId, Uint8Array>();
    const incrementalsByDoc = new Map<DocId, Array<{ id: DocId; bytes: Uint8Array }>>();
    const documents = new Map<DocId, Doc<AnyDoc>>();
    const unreadableSet = new Set<DocId>();
    let rootId: DocId = DOC_PREFIX_ROOT;

    for (const [key, bytes] of bundle) {
        if (key.includes(INCREMENTAL_KEY_SEPARATOR)) {
            const docId = getPersistedBaseDocId(key);
            const list = incrementalsByDoc.get(docId);
            if (list) {
                list.push({ id: key, bytes });
            } else {
                incrementalsByDoc.set(docId, [{ id: key, bytes }]);
            }
        } else {
            baseDocs.set(key, bytes);
        }
    }

    for (const [docId, entries] of incrementalsByDoc) {
        if (!baseDocs.has(docId)) {
            entries.sort((alpha, b) => compareIncrementalKeys(alpha.id, b.id));
            if (!allowUnreadableNonRoot || docId === DOC_PREFIX_ROOT) {
                throw new Error(
                    `[AutomergeRepository] Incremental chunk ${entries[0]!.id} references missing base document ${docId}`
                );
            }
            unreadableSet.add(docId);
        }
    }

    for (const [id, bytes] of baseDocs) {
        const incEntries = incrementalsByDoc.get(id);
        const combined = incEntries
            ? concatPersistenceBytes(
                  bytes,
                  incEntries.sort((alpha, b) => compareIncrementalKeys(alpha.id, b.id)).map((entry) => entry.bytes)
              )
            : bytes;
        try {
            documents.set(id, load<AnyDoc>(combined));
            // Match the root id exactly. `startsWith` also matched sibling ids
            // like `root-2`/`rootBackup`, so with several matches the
            // last-iterated one won and root assignment depended on Map
            // iteration order.
            if (id === DOC_PREFIX_ROOT) {
                rootId = id;
            }
        } catch (error) {
            if (!allowUnreadableNonRoot || id === DOC_PREFIX_ROOT) {
                throw error;
            }
            documents.delete(id);
            unreadableSet.add(id);
        }
    }

    for (const [id, doc] of documents) {
        documents.set(id, load(save(doc)));
    }

    return {
        documents,
        rootId,
        unreadableDocIds: [...unreadableSet].sort(compareStrings),
    };
}
