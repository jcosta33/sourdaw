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

type IncrementalEntry = { id: DocId; bytes: Uint8Array };

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

function groupBundleEntries(bundle: DocumentBundle): {
    baseDocs: Map<DocId, Uint8Array>;
    incrementalsByDoc: Map<DocId, IncrementalEntry[]>;
} {
    const baseDocs = new Map<DocId, Uint8Array>();
    const incrementalsByDoc = new Map<DocId, IncrementalEntry[]>();
    for (const [key, bytes] of bundle) {
        if (!key.includes(INCREMENTAL_KEY_SEPARATOR)) {
            baseDocs.set(key, bytes);
            continue;
        }
        const docId = getPersistedBaseDocId(key);
        const list = incrementalsByDoc.get(docId);
        if (list) {
            list.push({ id: key, bytes });
        } else {
            incrementalsByDoc.set(docId, [{ id: key, bytes }]);
        }
    }
    return { baseDocs, incrementalsByDoc };
}

function collectOrphanIncrementals(
    baseDocs: ReadonlyMap<DocId, Uint8Array>,
    incrementalsByDoc: ReadonlyMap<DocId, IncrementalEntry[]>,
    allowUnreadableNonRoot: boolean,
    unreadableSet: Set<DocId>
): void {
    for (const [docId, entries] of incrementalsByDoc) {
        if (baseDocs.has(docId)) {
            continue;
        }
        entries.sort((alpha, b) => compareIncrementalKeys(alpha.id, b.id));
        if (!allowUnreadableNonRoot || docId === DOC_PREFIX_ROOT) {
            const firstKey = entries[0]?.id ?? docId;
            throw new Error(
                `[AutomergeRepository] Incremental chunk ${firstKey} references missing base document ${docId}`
            );
        }
        unreadableSet.add(docId);
    }
}

function combineDocumentBytes(base: Uint8Array, entries: IncrementalEntry[] | undefined): Uint8Array {
    if (!entries) {
        return base;
    }
    entries.sort((alpha, b) => compareIncrementalKeys(alpha.id, b.id));
    return concatPersistenceBytes(
        base,
        entries.map((entry) => entry.bytes)
    );
}

/** Parse fallback for loadAll when the CRDT worker is unavailable. */
export function parseCrdtBundleSync(
    bundle: DocumentBundle,
    options: { allowUnreadableNonRoot?: boolean } = {}
): ParsedCrdtBundle {
    const allowUnreadableNonRoot = options.allowUnreadableNonRoot === true;
    const { baseDocs, incrementalsByDoc } = groupBundleEntries(bundle);
    const documents = new Map<DocId, Doc<AnyDoc>>();
    const unreadableSet = new Set<DocId>();
    let rootId: DocId = DOC_PREFIX_ROOT;

    collectOrphanIncrementals(baseDocs, incrementalsByDoc, allowUnreadableNonRoot, unreadableSet);

    for (const [id, bytes] of baseDocs) {
        const combined = combineDocumentBytes(bytes, incrementalsByDoc.get(id));
        try {
            documents.set(id, load<AnyDoc>(combined));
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
