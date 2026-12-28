import { type Doc, type Heads, getHeads } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import {
    getCurrentAutomergeStorageMutationOwner,
    runOutsideAutomergeStoragePublisherScope,
} from '#/infra/store/storage/createAutomergeStorage';

import { type DocId, DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { advanceDocumentIdentityEpoch, readDocumentIdentityEpoch } from '../../stores/documentIdentityEpoch';
import { advanceRootIdentityEpoch, readRootIdentityEpoch } from '../../stores/rootIdentityEpoch';
import { retainsActiveFrontier } from '../retainsActiveFrontier';

import {
    type ActiveRootInstallation,
    type AnyDoc,
    type ChangeListener,
    type CrdtChangeHint,
    type OwnedDocumentPublication,
    type RootInstallationListener,
} from './types';

/**
 * Shared repository state. Every owner reads and writes the same live document
 * map and identity epochs through the functions in this module.
 */
export type RepositoryState = {
    docs: Map<DocId, Doc<AnyDoc>>;
    rootId: DocId;
    mutationEpoch: number;
    lastHistoryDiscardEpoch: number;
    unownedMutationEpoch: number;
    readonly mutationEpochByOwner: WeakMap<object, number>;
    readonly documentPublicationsByOwner: WeakMap<object, readonly OwnedDocumentPublication[]>;
    readonly changeListeners: Set<ChangeListener>;
    readonly rootInstallationListeners: Set<RootInstallationListener>;
    readonly actorId: string;
    readonly documentIdentityEpoch: number;
    readonly rootIdentityEpoch: number;
};

function createRepositoryState(): RepositoryState {
    return {
        docs: new Map(),
        rootId: DOC_PREFIX_ROOT,
        mutationEpoch: 0,
        lastHistoryDiscardEpoch: 0,
        unownedMutationEpoch: 0,
        mutationEpochByOwner: new WeakMap(),
        documentPublicationsByOwner: new WeakMap(),
        changeListeners: new Set(),
        rootInstallationListeners: new Set(),
        // Automerge's actor ID must be a hex string with an even length; the
        // default shape it uses is a 16-byte (32-char) hex. `crypto.randomUUID()`
        // without hyphens gives us 32 hex chars for free and avoids allocating
        // (then discarding) a full Automerge document just to read its actor ID.
        actorId: crypto.randomUUID().replaceAll('-', ''),
        get documentIdentityEpoch(): number {
            return readDocumentIdentityEpoch();
        },
        get rootIdentityEpoch(): number {
            return readRootIdentityEpoch();
        },
    };
}

function markMutation(state: RepositoryState): void {
    state.mutationEpoch += 1;
    const owner = getCurrentAutomergeStorageMutationOwner();
    if (owner) {
        state.mutationEpochByOwner.set(owner, getMutationEpochForOwner(state, owner) + 1);
    } else {
        state.unownedMutationEpoch += 1;
    }
}

function markDocumentIdentityMutation(state: RepositoryState): void {
    advanceDocumentIdentityEpoch();
    markMutation(state);
}

function markRootIdentityMutation(): void {
    advanceRootIdentityEpoch();
}

function getMutationEpochForOwner(state: RepositoryState, owner: object): number {
    return state.mutationEpochByOwner.get(owner) ?? 0;
}

function readOwnedDocumentPublications(state: RepositoryState, owner: object): readonly OwnedDocumentPublication[] {
    return state.documentPublicationsByOwner.get(owner) ?? [];
}

export type PublicationObserver = {
    onPublished(): void;
};

export type PublishMutationInput<TDoc> = {
    readonly id: DocId;
    readonly updated: Doc<TDoc>;
    readonly previousHeads: Heads;
    readonly localSlots: readonly string[] | undefined;
    readonly publicationObserver?: PublicationObserver;
};

function headsChanged(updated: readonly string[], previous: readonly string[]): boolean {
    if (updated.length !== previous.length) {
        return true;
    }
    return updated.some((head) => !previous.includes(head));
}

function publishMutation<TDoc>(state: RepositoryState, input: PublishMutationInput<TDoc>): void {
    state.docs.set(input.id, input.updated);
    input.publicationObserver?.onPublished();
    markMutation(state);
    const owner = getCurrentAutomergeStorageMutationOwner();
    const heads = getHeads(input.updated);
    if (owner && headsChanged(heads, input.previousHeads)) {
        const publications = state.documentPublicationsByOwner.get(owner) ?? [];
        state.documentPublicationsByOwner.set(
            owner,
            Object.freeze([...publications, Object.freeze({ docId: input.id, heads: Object.freeze(heads) })])
        );
    }
    let hint: CrdtChangeHint | undefined;
    if (input.localSlots) {
        hint = { localSlots: input.localSlots };
    }
    notifyListeners(state, input.id, hint);
}

function retainsActiveHistory(previous: Doc<unknown>, replacement: Doc<unknown>): boolean {
    return retainsActiveFrontier(replacement, getHeads(previous));
}

function notifyListeners(state: RepositoryState, docId?: DocId, hint?: CrdtChangeHint): void {
    for (const listener of state.changeListeners) {
        try {
            runOutsideAutomergeStoragePublisherScope(() => listener(docId, hint));
        } catch (error) {
            logger.warn('[AutomergeRepository] Listener error:', error);
        }
    }
}

function notifyRootInstallation(state: RepositoryState, installation?: ActiveRootInstallation): void {
    const resolved: ActiveRootInstallation = installation ?? {
        kind: 'installed',
        document: state.docs.get(state.rootId),
    };
    for (const listener of state.rootInstallationListeners) {
        try {
            runOutsideAutomergeStoragePublisherScope(() => listener(resolved));
        } catch (error) {
            logger.warn('[AutomergeRepository] Root installation listener error:', error);
        }
    }
}

export const repositoryState = Object.freeze({
    createRepositoryState,
    markMutation,
    markDocumentIdentityMutation,
    markRootIdentityMutation,
    getMutationEpochForOwner,
    readOwnedDocumentPublications,
    publishMutation,
    retainsActiveHistory,
    notifyListeners,
    notifyRootInstallation,
});
