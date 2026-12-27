import {
    clone as cloneDoc,
    getHeads,
    load as loadDoc,
    merge as mergeDocs,
    save as saveDoc,
    type Doc,
} from '@automerge/automerge';

import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from '../repositories/crdtPersistence/concatPersistenceBytes';
import { settleMergedDuplicateClipIds } from '../repositories/settleMergedDuplicateClipIds';

import { haveSameHeads } from './haveSameHeads';

const INCREMENTAL_KEY_MARKER = ':incremental:';

export type LoadedDurableDoc = { doc: Doc<unknown>; bytes: Uint8Array; incrementalKeys: string[] };

function loadDurableDocWithIncrementals(bundle: DocumentBundle, docId: DocId): LoadedDurableDoc | null {
    const baseBytes = bundle.get(docId);
    if (!baseBytes) {
        return null;
    }
    const prefix = `${docId}${INCREMENTAL_KEY_MARKER}`;
    const incrementalKeys = Array.from(bundle.keys())
        .filter((key) => key.startsWith(prefix))
        .toSorted(compareIncrementalKeys);
    if (incrementalKeys.length === 0) {
        return { doc: loadDoc(baseBytes), bytes: baseBytes, incrementalKeys: [] };
    }
    const incrementalChunks = incrementalKeys
        .map((key) => bundle.get(key))
        .filter((chunk): chunk is Uint8Array => chunk !== undefined);
    const doc = loadDoc(concatPersistenceBytes(baseBytes, incrementalChunks));
    const compactedBytes = saveDoc(doc);
    return { doc: loadDoc(compactedBytes), bytes: compactedBytes, incrementalKeys };
}

function mergeWithDurableDoc(
    localRoot: Doc<unknown>,
    durable: LoadedDurableDoc | null
): {
    mergedDoc: Doc<unknown>;
    mergedHeads: string[];
    durableUnchanged: boolean;
    localChanged: boolean;
    durableBytes: Uint8Array | undefined;
    incrementalKeys: string[];
} {
    const localHeads = getHeads(localRoot).map(String);
    if (!durable) {
        return {
            mergedDoc: cloneDoc(localRoot),
            mergedHeads: localHeads,
            durableUnchanged: false,
            localChanged: false,
            durableBytes: undefined,
            incrementalKeys: [],
        };
    }

    const durableHeads = getHeads(durable.doc).map(String);
    const mergedDoc = settleMergedDuplicateClipIds(mergeDocs(cloneDoc(durable.doc), cloneDoc(localRoot)));
    const mergedHeads = getHeads(mergedDoc).map(String);
    return {
        mergedDoc,
        mergedHeads,
        durableUnchanged: haveSameHeads(durableHeads, mergedHeads),
        localChanged: !haveSameHeads(localHeads, mergedHeads),
        durableBytes: durable.bytes,
        incrementalKeys: durable.incrementalKeys,
    };
}

export const durableBranchDoc = Object.freeze({
    load: loadDurableDocWithIncrementals,
    merge: mergeWithDurableDoc,
});
