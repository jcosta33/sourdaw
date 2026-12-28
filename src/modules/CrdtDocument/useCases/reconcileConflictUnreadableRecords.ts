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

function classifyBundleGroupReason({
    baseDocId,
    keys,
    bundle,
    preservedRecords,
    knownReasons,
}: {
    baseDocId: DocId;
    keys: readonly string[];
    bundle: DocumentBundle;
    preservedRecords: ReadonlyMap<string, unknown>;
    knownReasons: ReadonlyMap<DocId, UnreadableStoredDocument['reason']>;
}): UnreadableStoredDocument['reason'] | null {
    const knownReason = knownReasons.get(baseDocId);
    if (knownReason && matchesPreservedGroup(keys, bundle, preservedRecords)) {
        return knownReason;
    }

    const baseBytes = bundle.get(baseDocId);
    if (!baseBytes) {
        return 'orphan-incremental';
    }

    const sortedIncrementalKeys = keys.filter((key) => key !== baseDocId).sort(compareIncrementalKeys);
    const incrementalChunks: Uint8Array[] = [];
    for (const key of sortedIncrementalKeys) {
        const chunk = bundle.get(key);
        if (chunk) {
            incrementalChunks.push(chunk);
        }
    }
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

function copyGroupToBundle(keys: readonly string[], source: DocumentBundle, target: DocumentBundle): void {
    for (const key of keys) {
        const bytes = source.get(key);
        if (bytes) {
            target.set(key, bytes);
        }
    }
}

function partitionConflictBundle(
    conflictBundle: DocumentBundle,
    preservedRecords: ReadonlyMap<string, unknown>,
    knownReasons: ReadonlyMap<DocId, UnreadableStoredDocument['reason']>
): {
    readableBundle: DocumentBundle;
    detectedUnreadableRecords: UnreadableStoredRecordMap;
    detectedUnreadableDocuments: UnreadableStoredDocument[];
} {
    const readableBundle: DocumentBundle = new Map();
    const detectedUnreadableRecords: UnreadableStoredRecordMap = new Map();
    const detectedUnreadableDocuments: UnreadableStoredDocument[] = [];
    const grouped = groupBundleKeys(conflictBundle);

    for (const [baseDocId, keys] of grouped) {
        if (baseDocId === DOC_PREFIX_ROOT) {
            copyGroupToBundle(keys, conflictBundle, readableBundle);
            continue;
        }
        const unreadableReason = classifyBundleGroupReason({
            baseDocId,
            keys,
            bundle: conflictBundle,
            preservedRecords,
            knownReasons,
        });
        if (unreadableReason === null) {
            copyGroupToBundle(keys, conflictBundle, readableBundle);
            continue;
        }
        const sortedKeys = [...keys].sort(compareStrings);
        for (const key of sortedKeys) {
            const bytes = conflictBundle.get(key);
            if (bytes) {
                detectedUnreadableRecords.set(key, new Uint8Array(bytes));
            }
        }
        detectedUnreadableDocuments.push({ docId: baseDocId, keys: sortedKeys, reason: unreadableReason });
    }

    return { readableBundle, detectedUnreadableRecords, detectedUnreadableDocuments };
}

export type ReconciledConflictBundle = {
    readonly readableBundle: DocumentBundle;
    readonly applyUnreadableState: () => void;
};

export function reconcileConflictUnreadableRecords({
    state,
    localDocumentIds,
    conflict,
}: {
    state: CrdtPersistenceQueueState;
    localDocumentIds: Iterable<DocId>;
    conflict: ConflictSnapshotWithUnreadable;
}): ReconciledConflictBundle {
    const conflictUnreadableRecords = conflict.unreadableRecords ?? new Map<string, unknown>();
    const conflictUnreadableDocuments = conflict.unreadableDocuments ?? [];

    if (
        state.preservedUnreadableRecords.size === 0 &&
        state.pendingDeletedUnreadableDocIds.size === 0 &&
        conflictUnreadableRecords.size === 0 &&
        getPersistenceMembershipConflict(localDocumentIds, conflict.bundle) === null
    ) {
        return { readableBundle: conflict.bundle, applyUnreadableState: () => undefined };
    }

    const knownReasons = new Map<DocId, UnreadableStoredDocument['reason']>();
    for (const doc of state.unreadableStoredDocuments) {
        knownReasons.set(doc.docId, doc.reason);
    }

    const { readableBundle, detectedUnreadableRecords, detectedUnreadableDocuments } = partitionConflictBundle(
        conflict.bundle,
        state.preservedUnreadableRecords,
        knownReasons
    );

    const merged = mergeUnreadableStoredData(
        { unreadableRecords: conflictUnreadableRecords, unreadableDocuments: conflictUnreadableDocuments },
        { unreadableRecords: detectedUnreadableRecords, unreadableDocuments: detectedUnreadableDocuments }
    );

    const pendingDeleted = state.pendingDeletedUnreadableDocIds;
    const filteredRecords: UnreadableStoredRecordMap = new Map();
    for (const [key, value] of merged.unreadableRecords) {
        if (!pendingDeleted.has(getPersistedBaseDocId(key))) {
            filteredRecords.set(key, value);
        }
    }
    const filteredDocuments = merged.unreadableDocuments.filter((entry) => !pendingDeleted.has(entry.docId));

    return {
        readableBundle,
        applyUnreadableState: () => {
            state.preservedUnreadableRecords = filteredRecords;
            state.unreadableStoredDocuments = filteredDocuments;
            state.persistedPreservedRecordKeys = new Set(filteredRecords.keys());
            unreadableStoredDocumentsStore.set(filteredDocuments);
        },
    };
}
