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

export function sanitizePersistedActionHistoryBundle({
    bundle,
}: SanitizePersistedActionHistoryBundleInput): SanitizePersistedActionHistoryBundleOutput {
    const sanitized_bundle = new Map(bundle);
    const unreadableRecords: UnreadableStoredRecordMap = new Map();
    const unreadableDocuments: UnreadableStoredDocument[] = [];
    const grouped = new Map<DocId, { hasBase: boolean; incrementalKeys: string[] }>();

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

    let changed = false;

    for (const [document_id, group] of grouped) {
        const incremental_keys = group.incrementalKeys.sort(compareIncrementalKeys);
        if (!group.hasBase) {
            if (document_id === DOC_PREFIX_ROOT) {
                const missingKey = incremental_keys[0] ?? document_id;
                throw new Error(
                    `[CrdtDocument] Incremental chunk ${missingKey} references missing base document ${document_id}`
                );
            }
            isolateUnreadableGroup({
                baseDocId: document_id,
                keys: incremental_keys,
                reason: 'orphan-incremental',
                sourceBundle: bundle,
                sanitizedBundle: sanitized_bundle,
                unreadableRecords,
                unreadableDocuments,
            });
            continue;
        }

        const document_bytes = bundle.get(document_id);
        if (!document_bytes) {
            continue;
        }

        let document: ReturnType<typeof load<PersistedDocument>>;
        try {
            const incremental_chunks = incremental_keys
                .map((key) => bundle.get(key))
                .filter((chunk): chunk is Uint8Array => chunk !== undefined);
            document = load<PersistedDocument>(concatPersistenceBytes(document_bytes, incremental_chunks));
        } catch (error) {
            if (document_id === DOC_PREFIX_ROOT) {
                throw error;
            }
            isolateUnreadableGroup({
                baseDocId: document_id,
                keys: [document_id, ...incremental_keys],
                reason: 'corrupt-document',
                sourceBundle: bundle,
                sanitizedBundle: sanitized_bundle,
                unreadableRecords,
                unreadableDocuments,
            });
            continue;
        }

        let document_changed = false;
        if (document.actionHistory !== undefined) {
            const sanitized_history = sanitize_action_history_state(document.actionHistory);
            if (sanitized_history !== document.actionHistory) {
                document = change(document, (draft) => {
                    draft.actionHistory = sanitized_history;
                });
                document_changed = true;
            }
        }

        if (document_changed) {
            changed = true;
            sanitized_bundle.set(document_id, save(document));
            for (const key of incremental_keys) {
                sanitized_bundle.delete(key);
            }
        }
    }

    unreadableDocuments.sort((left, right) => compareStrings(left.docId, right.docId));

    if (!changed && unreadableDocuments.length === 0) {
        return { bundle, changed: false, unreadableRecords, unreadableDocuments };
    }
    return { bundle: sanitized_bundle, changed, unreadableRecords, unreadableDocuments };
}
