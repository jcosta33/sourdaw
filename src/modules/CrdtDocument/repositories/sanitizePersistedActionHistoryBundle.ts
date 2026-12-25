import { change, load, save } from '@automerge/automerge';

import { sanitize_action_history_state } from '../models/ActionHistoryState';
import { DOC_PREFIX_ROOT, type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import {
    getPersistedBaseDocId,
    type UnreadableStoredDocument,
    type UnreadableStoredRecordMap,
} from '../models/UnreadableStoredDocument';

import { compareIncrementalKeys } from './crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from './crdtPersistence/concatPersistenceBytes';

type PersistedDocument = {
    actionHistory?: unknown;
};

type SanitizePersistedActionHistoryBundleInput = {
    bundle: DocumentBundle;
};

type SanitizePersistedActionHistoryBundleOutput = {
    bundle: DocumentBundle;
    changed: boolean;
    unreadableRecords: UnreadableStoredRecordMap;
    unreadableDocuments: readonly UnreadableStoredDocument[];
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

function isolateUnreadableGroup({
    baseDocId,
    keys,
    reason,
    sourceBundle,
    sanitizedBundle,
    unreadableRecords,
    unreadableDocuments,
}: {
    baseDocId: DocId;
    keys: readonly string[];
    reason: UnreadableStoredDocument['reason'];
    sourceBundle: DocumentBundle;
    sanitizedBundle: DocumentBundle;
    unreadableRecords: UnreadableStoredRecordMap;
    unreadableDocuments: UnreadableStoredDocument[];
}): void {
    const sortedKeys = [...keys].sort(compareStrings);
    for (const key of sortedKeys) {
        const bytes = sourceBundle.get(key);
        if (bytes) {
            unreadableRecords.set(key, new Uint8Array(bytes));
        }
        sanitizedBundle.delete(key);
    }
    unreadableDocuments.push({ docId: baseDocId, keys: sortedKeys, reason });
}

type GroupedBundleDoc = { hasBase: boolean; incrementalKeys: string[] };

function groupBundleDocuments(bundle: DocumentBundle): Map<DocId, GroupedBundleDoc> {
    const grouped = new Map<DocId, GroupedBundleDoc>();
    for (const key of bundle.keys()) {
        const baseDocId = getPersistedBaseDocId(key);
        let group = grouped.get(baseDocId);
        if (!group) {
            group = { hasBase: false, incrementalKeys: [] };
            grouped.set(baseDocId, group);
        }
        if (key === baseDocId) {
            group.hasBase = true;
        } else {
            group.incrementalKeys.push(key);
        }
    }
    return grouped;
}

function loadDocumentForSanitization(
    documentId: DocId,
    documentBytes: Uint8Array,
    incrementalKeys: readonly string[],
    bundle: DocumentBundle
): ReturnType<typeof load<PersistedDocument>> {
    const chunks: Uint8Array[] = [];
    for (const key of incrementalKeys) {
        const chunk = bundle.get(key);
        if (chunk) {
            chunks.push(chunk);
        }
    }
    return load<PersistedDocument>(concatPersistenceBytes(documentBytes, chunks));
}

function sanitizeLoadedActionHistory(document: ReturnType<typeof load<PersistedDocument>>): {
    document: ReturnType<typeof load<PersistedDocument>>;
    changed: boolean;
} {
    if (document.actionHistory === undefined) {
        return { document, changed: false };
    }
    const sanitizedHistory = sanitize_action_history_state(document.actionHistory);
    if (sanitizedHistory === document.actionHistory) {
        return { document, changed: false };
    }
    const updated = change(document, (draft) => {
        draft.actionHistory = sanitizedHistory;
    });
    return { document: updated, changed: true };
}

function processGroupedDocument(
    documentId: DocId,
    group: GroupedBundleDoc,
    state: {
        sourceBundle: DocumentBundle;
        sanitizedBundle: DocumentBundle;
        unreadableRecords: UnreadableStoredRecordMap;
        unreadableDocuments: UnreadableStoredDocument[];
    }
): boolean {
    const incrementalKeys = group.incrementalKeys.sort(compareIncrementalKeys);
    if (!group.hasBase) {
        if (documentId === DOC_PREFIX_ROOT) {
            const missingKey = incrementalKeys[0] ?? documentId;
            throw new Error(
                `[CrdtDocument] Incremental chunk ${missingKey} references missing base document ${documentId}`
            );
        }
        isolateUnreadableGroup({
            baseDocId: documentId,
            keys: incrementalKeys,
            reason: 'orphan-incremental',
            ...state,
        });
        return false;
    }

    const documentBytes = state.sourceBundle.get(documentId);
    if (!documentBytes) {
        return false;
    }

    let document: ReturnType<typeof load<PersistedDocument>>;
    try {
        document = loadDocumentForSanitization(documentId, documentBytes, incrementalKeys, state.sourceBundle);
    } catch (error) {
        if (documentId === DOC_PREFIX_ROOT) {
            throw error;
        }
        isolateUnreadableGroup({
            baseDocId: documentId,
            keys: [documentId, ...incrementalKeys],
            reason: 'corrupt-document',
            ...state,
        });
        return false;
    }

    const sanitized = sanitizeLoadedActionHistory(document);
    if (!sanitized.changed) {
        return false;
    }
    state.sanitizedBundle.set(documentId, save(sanitized.document));
    for (const key of incrementalKeys) {
        state.sanitizedBundle.delete(key);
    }
    return true;
}

export function sanitizePersistedActionHistoryBundle({
    bundle,
}: SanitizePersistedActionHistoryBundleInput): SanitizePersistedActionHistoryBundleOutput {
    const sanitized_bundle = new Map(bundle);
    const unreadableRecords: UnreadableStoredRecordMap = new Map();
    const unreadableDocuments: UnreadableStoredDocument[] = [];
    const grouped = groupBundleDocuments(bundle);
    const state = { sourceBundle: bundle, sanitizedBundle: sanitized_bundle, unreadableRecords, unreadableDocuments };

    let changed = false;
    for (const [documentId, group] of grouped) {
        if (processGroupedDocument(documentId, group, state)) {
            changed = true;
        }
    }

    unreadableDocuments.sort((left, right) => compareStrings(left.docId, right.docId));

    if (!changed && unreadableDocuments.length === 0) {
        return { bundle, changed: false, unreadableRecords, unreadableDocuments };
    }
    return { bundle: sanitized_bundle, changed, unreadableRecords, unreadableDocuments };
}
