import { type Doc, type Heads, getChanges, getHeads, view } from '@automerge/automerge';

import { type DocId } from '../../models/CrdtDocumentTypes';

import { type RepositoryState, getMutationEpochForOwner, readOwnedDocumentPublications } from './repositoryState';
import {
    type AnyDoc,
    type ChangeListener,
    type OwnedDocumentPublication,
    type RootInstallationListener,
} from './types';

function readRootId(state: RepositoryState): DocId {
    return state.rootId;
}

function readActorId(state: RepositoryState): string {
    return state.actorId;
}

/** Get a document by ID (read-only). */
function readDocument<TDoc = AnyDoc>(state: RepositoryState, id: DocId): Doc<TDoc> | undefined {
    return state.docs.get(id) as Doc<TDoc> | undefined;
}

/** Read one historical document state without replacing current authority. */
function readDocumentAtHeads<TDoc = AnyDoc>(state: RepositoryState, id: DocId, heads: Heads): Doc<TDoc> | undefined {
    const doc = state.docs.get(id);
    if (!doc) {
        return undefined;
    }
    return view(doc, heads) as Doc<TDoc>;
}

function hasDocument(state: RepositoryState, id: DocId): boolean {
    return state.docs.has(id);
}

function listDocumentIds(state: RepositoryState): DocId[] {
    return Array.from(state.docs.keys());
}

function readDocumentIdentityEpoch(state: RepositoryState): number {
    return state.documentIdentityEpoch;
}

function readRootIdentityEpoch(state: RepositoryState): number {
    return state.rootIdentityEpoch;
}

function readMutationEpoch(state: RepositoryState): number {
    return state.mutationEpoch;
}

function readLastHistoryDiscardEpoch(state: RepositoryState): number {
    return state.lastHistoryDiscardEpoch;
}

/**
 * Monotonic epoch for the project mutations no in-flight action authored:
 * collaborator patches, direct document writes, and project replacement.
 *
 * `getMutationEpoch` counts these too, so it cannot answer "did anything
 * other than my own batch move the project" — every action a batch runs
 * moves it. This one can, which is what an in-flight authorization check
 * needs.
 */
function readUnownedMutationEpoch(state: RepositoryState): number {
    return state.unownedMutationEpoch;
}

/** Subscribe to document changes (for the projection bridge). */
function subscribeToChanges(state: RepositoryState, listener: ChangeListener): () => void {
    state.changeListeners.add(listener);
    return () => {
        state.changeListeners.delete(listener);
    };
}

/** Observe root membership and identity installations independently of publication. */
function subscribeToRootInstallation(state: RepositoryState, listener: RootInstallationListener): () => void {
    state.rootInstallationListeners.add(listener);
    return () => {
        state.rootInstallationListeners.delete(listener);
    };
}

/** Get the incremental changes since a given set of heads. */
function readChangesSinceHeads(state: RepositoryState, id: DocId, heads: Heads): Uint8Array[] {
    const doc = state.docs.get(id);
    if (!doc) {
        return [];
    }
    return getChanges(view(doc, heads), doc);
}

/** Get the current heads of a document (for sync protocol). */
function readDocumentHeads(state: RepositoryState, id: DocId): Heads | undefined {
    const doc = state.docs.get(id);
    if (!doc) {
        return undefined;
    }
    return getHeads(doc);
}

export function createDocumentQueries(state: RepositoryState) {
    return {
        getRootId: (): DocId => readRootId(state),
        getActorId: (): string => readActorId(state),
        getDoc: <TDoc = AnyDoc>(id: DocId): Doc<TDoc> | undefined => readDocument<TDoc>(state, id),
        getDocAtHeads: <TDoc = AnyDoc>(id: DocId, heads: Heads): Doc<TDoc> | undefined =>
            readDocumentAtHeads<TDoc>(state, id, heads),
        hasDoc: (id: DocId): boolean => hasDocument(state, id),
        getDocIds: (): DocId[] => listDocumentIds(state),
        getDocumentIdentityEpoch: (): number => readDocumentIdentityEpoch(state),
        getRootIdentityEpoch: (): number => readRootIdentityEpoch(state),
        getMutationEpoch: (): number => readMutationEpoch(state),
        getLastHistoryDiscardEpoch: (): number => readLastHistoryDiscardEpoch(state),
        getUnownedMutationEpoch: (): number => readUnownedMutationEpoch(state),
        getMutationEpochForOwner: (owner: object): number => getMutationEpochForOwner(state, owner),
        readOwnedDocumentPublications: (owner: object): readonly OwnedDocumentPublication[] =>
            readOwnedDocumentPublications(state, owner),
        onChange: (listener: ChangeListener): (() => void) => subscribeToChanges(state, listener),
        onRootInstallation: (listener: RootInstallationListener): (() => void) =>
            subscribeToRootInstallation(state, listener),
        getChanges: (id: DocId, heads: Heads): Uint8Array[] => readChangesSinceHeads(state, id, heads),
        getHeads: (id: DocId): Heads | undefined => readDocumentHeads(state, id),
    };
}
