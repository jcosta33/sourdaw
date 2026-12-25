import { load } from '@automerge/automerge';

import { DOC_PREFIX_ROOT, type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import {
    getPersistedBaseDocId,
    type UnreadableStoredDocument,
    type UnreadableStoredRecordMap,
} from '../models/UnreadableStoredDocument';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from '../repositories/crdtPersistence/concatPersistenceBytes';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { toPersistenceBytes } from '../repositories/crdtPersistence/toPersistenceBytes';
import { unreadableStoredDocumentsStore } from '../stores/unreadableStoredDocumentsStore';

import { type CrdtPersistenceQueueState } from './crdtPersistenceQueueTypes';
import { getPersistenceMembershipConflict } from './getPersistenceMembershipConflict';
import { mergeUnreadableStoredData } from './mergeUnreadableStoredData';

export type ConflictSnapshotWithUnreadable = {
    authority: CrdtPersistenceAuthority;
    bundle: DocumentBundle;
    unreadableRecords?: ReadonlyMap<string, unknown>;
    unreadableDocuments?: readonly UnreadableStoredDocument[];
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

function areBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index++) {
        if (left[index] !== right[index]) {
            return false;
        }
    }
    return true;
}

function matchesPreservedGroup(
    keys: readonly string[],
    bundle: DocumentBundle,
    preservedRecords: ReadonlyMap<string, unknown>
): boolean {
    if (keys.length === 0) {
        return false;
    }
    for (const key of keys) {
        const preservedBytes = toPersistenceBytes(preservedRecords.get(key));
        const incomingBytes = bundle.get(key);
        if (!preservedBytes || !incomingBytes || !areBytesEqual(preservedBytes, incomingBytes)) {
            return false;
        }
    }
    return true;
}

function classifyBundleGroupReason(
    baseDocId: DocId,
    keys: readonly string[],
    bundle: DocumentBundle,
    preservedRecords: ReadonlyMap<string, unknown>,
    knownReasons: ReadonlyMap<DocId, UnreadableStoredDocument['reason']>
): UnreadableStoredDocument['reason'] | null {
    const knownReason = knownReasons.get(baseDocId);
    if (knownReason && matchesPreservedGroup(keys, bundle, preservedRecords)) {
        return knownReason;
    }

    const baseBytes = bundle.get(baseDocId);
    if (!baseBytes) {
        return 'orphan-incremental';
    }

    const incrementalChunks = keys
        .filter((key) => key !== baseDocId)
        .sort(compareIncrementalKeys)
        .map((key) => bundle.get(key))
        .filter((chunk): chunk is Uint8Array => chunk !== undefined);
    try {
        load(concatPersistenceBytes(baseBytes, incrementalChunks));
        return null;
    } catch {
        return 'corrupt-document';
    }
}

function groupBundleKeys(bundle: DocumentBundle): Map<DocId, string[]> {
    const grouped = new Map<DocId, string[]>();
    for (const key of bundle.keys()) {
        const baseDocId = getPersistedBaseDocId(key);
        const existing = grouped.get(baseDocId);
        if (existing) {
            existing.push(key);
        } else {
            grouped.set(baseDocId, [key]);
        }
    }
    return grouped;
}

export function reconcileConflictUnreadableRecords({
    state,
    localDocumentIds,
    conflict,
}: {
    state: CrdtPersistenceQueueState;
    localDocumentIds: Iterable<DocId>;
    conflict: ConflictSnapshotWithUnreadable;
}): DocumentBundle {
    const conflictUnreadableRecords = conflict.unreadableRecords ?? new Map<string, unknown>();
    const conflictUnreadableDocuments = conflict.unreadableDocuments ?? [];

    if (
        state.preservedUnreadableRecords.size === 0 &&
        conflictUnreadableRecords.size === 0 &&
        getPersistenceMembershipConflict(localDocumentIds, conflict.bundle) === null
    ) {
        return conflict.bundle;
    }

    const knownReasons = new Map<DocId, UnreadableStoredDocument['reason']>();
    for (const doc of state.unreadableStoredDocuments) {
        knownReasons.set(doc.docId, doc.reason);
    }

    const readableBundle: DocumentBundle = new Map();
    const detectedUnreadableRecords: UnreadableStoredRecordMap = new Map();
    const detectedUnreadableDocuments: UnreadableStoredDocument[] = [];
    const grouped = groupBundleKeys(conflict.bundle);

    for (const [baseDocId, keys] of grouped) {
        if (baseDocId === DOC_PREFIX_ROOT) {
            for (const key of keys) {
                const bytes = conflict.bundle.get(key);
                if (bytes) {
                    readableBundle.set(key, bytes);
                }
            }
            continue;
        }

        const unreadableReason = classifyBundleGroupReason(
            baseDocId,
            keys,
            conflict.bundle,
            state.preservedUnreadableRecords,
            knownReasons
        );
        if (unreadableReason === null) {
            for (const key of keys) {
                const bytes = conflict.bundle.get(key);
                if (bytes) {
                    readableBundle.set(key, bytes);
                }
            }
            continue;
        }

        const sortedKeys = [...keys].sort(compareStrings);
        for (const key of sortedKeys) {
            const bytes = conflict.bundle.get(key);
            if (bytes) {
                detectedUnreadableRecords.set(key, new Uint8Array(bytes));
            }
        }
        detectedUnreadableDocuments.push({ docId: baseDocId, keys: sortedKeys, reason: unreadableReason });
    }

    const merged = mergeUnreadableStoredData(
        { unreadableRecords: conflictUnreadableRecords, unreadableDocuments: conflictUnreadableDocuments },
        { unreadableRecords: detectedUnreadableRecords, unreadableDocuments: detectedUnreadableDocuments }
    );

    state.preservedUnreadableRecords = merged.unreadableRecords;
    state.unreadableStoredDocuments = merged.unreadableDocuments;
    state.persistedPreservedRecordKeys = new Set(merged.unreadableRecords.keys());
    unreadableStoredDocumentsStore.set(merged.unreadableDocuments);

    return readableBundle;
}
