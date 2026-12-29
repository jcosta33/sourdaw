import { type ChangeFn, type Doc, change, getHeads, init, load, merge } from '@automerge/automerge';

import { type DocId, DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { settleMergedDuplicateClipIds } from '../settleMergedDuplicateClipIds';

import { crdtWorkerBridge } from './crdtWorkerBridge';
import { type ChangeWithValidationInput, type PublishPreparedInput, type ValidatedChange } from './prospectiveMutation';
import { type RepositoryState, repositoryState } from './repositoryState';
import { type AnyDoc, type ProspectiveValidation } from './types';

export type ChangeDocumentInput<TDoc> = {
    readonly id: DocId;
    readonly changeFn: ChangeFn<TDoc>;
    readonly message: string | undefined;
    readonly snapshotTransaction: object | undefined;
    readonly localSlots: readonly string[] | undefined;
    readonly prospectiveValidation: ProspectiveValidation<TDoc> | undefined;
    readonly beforeChange: ((document: Readonly<TDoc>) => void) | undefined;
};

type SnapshotDependencies = {
    readonly captureBeforeMutation: (id: DocId, snapshotTransaction?: object) => void;
};

type ProspectiveDependencies = {
    changeWithValidation<TDoc>(input: ChangeWithValidationInput<TDoc>): ValidatedChange<TDoc>;
    publishPreparedCandidate<TDoc>(input: PublishPreparedInput<TDoc>): void;
    hasPreparedCandidate(candidate: object): boolean;
};

type MutationContext = {
    readonly state: RepositoryState;
    readonly snapshots: SnapshotDependencies;
    readonly prospective: ProspectiveDependencies;
};

/** Create a new empty project with a root document. */
function createProject(context: MutationContext, _name: string): DocId {
    const { state } = context;
    const hadDocuments = state.docs.size > 0;
    const removedInstalledRoot = state.docs.has(state.rootId);
    state.docs.clear();
    if (removedInstalledRoot) {
        repositoryState.markRootIdentityMutation();
    }
    // The worker replica is deliberately NOT dropped here. saveAllOffThread's
    // ancestry check already reseeds the new root, which keeps the next full
    // save off-thread; nulling would force it back onto the main thread at
    // exactly the moment compaction is most likely to run.
    state.rootId = DOC_PREFIX_ROOT;
    try {
        state.docs.set(state.rootId, init<AnyDoc>());
    } catch (error) {
        crdtWorkerBridge.clearCrdtWorkerShadowHeads();
        if (hadDocuments) {
            repositoryState.markDocumentIdentityMutation(state);
        }
        repositoryState.notifyRootInstallation(state);
        throw error;
    }
    if (!removedInstalledRoot) {
        repositoryState.markRootIdentityMutation();
    }
    repositoryState.markDocumentIdentityMutation(state);
    repositoryState.notifyRootInstallation(state);

    return state.rootId;
}

/**
 * Create a new child document and register it.
 * Returns the DocId.
 */
function createChildDoc(context: MutationContext, docId: DocId, snapshotTransaction?: object): DocId {
    const { state } = context;
    context.snapshots.captureBeforeMutation(docId, snapshotTransaction);
    const doc = init<AnyDoc>();
    state.docs.set(docId, doc);
    if (docId === state.rootId) {
        repositoryState.markRootIdentityMutation();
    }
    repositoryState.markDocumentIdentityMutation(state);
    if (docId === state.rootId) {
        repositoryState.notifyRootInstallation(state);
    }
    return docId;
}

/** Insert or replace a document (used by branching). */
function insertDoc(context: MutationContext, docId: DocId, doc: Doc<unknown>, snapshotTransaction?: object): void {
    const { state } = context;
    context.snapshots.captureBeforeMutation(docId, snapshotTransaction);
    state.docs.set(docId, doc);
    if (docId === state.rootId) {
        repositoryState.markRootIdentityMutation();
    }
    repositoryState.markDocumentIdentityMutation(state);
    if (docId === state.rootId) {
        repositoryState.notifyRootInstallation(state);
    }
}

/** Publish already-committed document identities/content to projections and peer sync. */
function publishDocumentChanges(context: MutationContext, docIds: readonly DocId[]): void {
    const { state } = context;
    for (const docId of new Set(docIds)) {
        if (state.docs.has(docId)) {
            repositoryState.notifyListeners(state, docId);
        }
    }
}

/**
 * Apply a mutation to a document.
 * This is the primary mutation entry point — all CRDT writes go through here.
 *
 * @param message - Optional semantic message attached to the Automerge change.
 *   Used for history inspection (`getHistory()` returns this in `DecodedChange.message`).
 * @param localSlots - Document keys a local CRDT-backed store wrote in this
 *   change. Supplying them marks the change as locally originated and lets
 *   the projection bridge skip re-reading slots the writer already owns
 *   (audit CC-1). Omit for every document-origin write.
 */
function changeDocument<TDoc = AnyDoc>(context: MutationContext, input: ChangeDocumentInput<TDoc>): void {
    const { state } = context;
    const doc = state.docs.get(input.id) as Doc<TDoc> | undefined;
    if (!doc) {
        throw new Error(`Document not found: ${input.id}`);
    }
    const validation = input.prospectiveValidation;
    if (validation?.preparedCandidate) {
        const prepared = validation.preparedCandidate;
        if (!context.prospective.hasPreparedCandidate(prepared)) {
            throw new Error('Unknown prospective candidate');
        }
        input.beforeChange?.(doc);
        context.prospective.publishPreparedCandidate({
            id: input.id,
            message: input.message,
            snapshotTransaction: input.snapshotTransaction,
            localSlots: input.localSlots,
            validation,
        });
        return;
    }

    input.beforeChange?.(doc);
    if (validation) {
        const { previousHeads, updated } = context.prospective.changeWithValidation({
            id: input.id,
            doc,
            changeFn: input.changeFn,
            message: input.message,
            snapshotTransaction: input.snapshotTransaction,
            validation,
        });
        repositoryState.publishMutation(state, {
            id: input.id,
            updated,
            previousHeads,
            localSlots: input.localSlots,
            publicationObserver: validation,
        });
        return;
    }

    context.snapshots.captureBeforeMutation(input.id, input.snapshotTransaction);
    const previousHeads = getHeads(doc);
    let updated: Doc<TDoc>;
    if (input.message) {
        updated = change(doc, { message: input.message }, input.changeFn);
    } else {
        updated = change(doc, input.changeFn);
    }
    repositoryState.publishMutation(state, {
        id: input.id,
        updated,
        previousHeads,
        localSlots: input.localSlots,
    });
}

type ReplaceDocContentOptions = {
    readonly preservesLivePlayback?: boolean;
    readonly snapshotTransaction?: object;
};

function replaceDocContent(
    context: MutationContext,
    id: DocId,
    doc: Doc<unknown>,
    { preservesLivePlayback, snapshotTransaction }: ReplaceDocContentOptions
): void {
    const { state } = context;
    context.snapshots.captureBeforeMutation(id, snapshotTransaction);
    state.docs.set(id, doc);
    if (id === state.rootId) {
        repositoryState.markRootIdentityMutation();
    }
    repositoryState.markDocumentIdentityMutation(state);
    if (id === state.rootId) {
        if (preservesLivePlayback) {
            repositoryState.notifyRootInstallation(state, {
                kind: 'installed',
                document: state.docs.get(state.rootId),
                preservesLivePlayback: true,
            });
        } else {
            repositoryState.notifyRootInstallation(state);
        }
    }
    repositoryState.notifyListeners(state, id);
}

/**
 * Replace a document directly (used by sync protocol after receiveSyncMessage).
 * Notifies listeners so response sync messages can be generated.
 */
function replaceDoc(context: MutationContext, id: DocId, doc: Doc<unknown>, snapshotTransaction?: object): void {
    replaceDocContent(context, id, doc, { snapshotTransaction });
}

/** Replace the active root with continuity content while preserving live playback. */
function replaceRootPreservingLivePlayback(
    context: MutationContext,
    doc: Doc<unknown>,
    snapshotTransaction?: object
): void {
    replaceDocContent(context, context.state.rootId, doc, { preservesLivePlayback: true, snapshotTransaction });
}

/**
 * Replace active-root content without changing which root installation is active.
 * Same-target branch merge and its exact rollback use this narrow repository path.
 */
function replaceRootContentPreservingIdentity(
    context: MutationContext,
    doc: Doc<unknown>,
    snapshotTransaction?: object
): void {
    const { state } = context;
    if (!state.docs.has(state.rootId)) {
        throw new Error(`Document not found: ${state.rootId}`);
    }

    context.snapshots.captureBeforeMutation(state.rootId, snapshotTransaction);
    state.docs.set(state.rootId, doc);
    repositoryState.markDocumentIdentityMutation(state);
    repositoryState.notifyListeners(state, state.rootId);
}

/**
 * Replace a document with another doc sharing the stored doc's lineage — a sync merge
 * (`receiveSyncMessage` applied to a clone of the local doc) or a rollback to earlier heads
 * of the same doc. The document identity is unchanged, so only the mutation epoch moves. The
 * caller registers the id first: `automergeSync.ts` calls `createCrdtDoc` before applying a
 * sync to a new document, so this never has to decide "new vs existing" the way
 * `mergeRemoteDoc` does.
 */
function replaceDocInLineage(
    context: MutationContext,
    id: DocId,
    doc: Doc<unknown>,
    snapshotTransaction?: object
): void {
    const { state } = context;
    const previous = state.docs.get(id);
    const discardsHistory = previous !== undefined && !repositoryState.retainsActiveHistory(previous, doc);
    context.snapshots.captureBeforeMutation(id, snapshotTransaction);
    state.docs.set(id, doc);
    repositoryState.markMutation(state);
    if (discardsHistory) {
        state.lastHistoryDiscardEpoch = state.mutationEpoch;
    }
    repositoryState.notifyListeners(state, id);
}

/**
 * Merge a remote document's binary state into a local document.
 * Used for sync and merge-on-open.
 */
function mergeRemoteDoc(context: MutationContext, id: DocId, binary: Uint8Array, snapshotTransaction?: object): void {
    const { state } = context;
    const incoming = load<AnyDoc>(binary);
    const isNewDocument = !state.docs.has(id);

    context.snapshots.captureBeforeMutation(id, snapshotTransaction);
    const local = state.docs.get(id);
    if (local === undefined) {
        state.docs.set(id, incoming);
    } else {
        state.docs.set(id, settleMergedDuplicateClipIds(merge(local, incoming)));
    }

    if (isNewDocument) {
        if (id === state.rootId) {
            repositoryState.markRootIdentityMutation();
        }
        repositoryState.markDocumentIdentityMutation(state);
    } else {
        repositoryState.markMutation(state);
    }
    if (isNewDocument && id === state.rootId) {
        repositoryState.notifyRootInstallation(state);
    }
    repositoryState.notifyListeners(state, id);
}

/** Remove a document. */
function removeDoc(context: MutationContext, id: DocId, snapshotTransaction?: object): void {
    const { state } = context;
    if (!state.docs.has(id)) {
        return;
    }
    context.snapshots.captureBeforeMutation(id, snapshotTransaction);
    state.docs.delete(id);
    if (id === state.rootId) {
        repositoryState.markRootIdentityMutation();
    }
    repositoryState.markDocumentIdentityMutation(state);
    if (id === state.rootId) {
        repositoryState.notifyRootInstallation(state);
    }
}

/** Clear all documents and listeners. */
function reset(context: MutationContext): void {
    const { state } = context;
    state.docs.clear();
    // Teardown boundary: no documents remain to compact, so dropping the
    // replica costs nothing and stops recorded heads outliving the session
    // that produced them.
    crdtWorkerBridge.clearCrdtWorkerShadowHeads();
    state.rootId = DOC_PREFIX_ROOT;
    repositoryState.markRootIdentityMutation();
    repositoryState.markDocumentIdentityMutation(state);
    repositoryState.notifyRootInstallation(state, { kind: 'reset' });
    // Drop change listeners too: otherwise projection-bridge subscriptions
    // from a previous session keep firing on the next session's edits.
    state.changeListeners.clear();
    state.rootInstallationListeners.clear();
}

export function createDocumentMutations(
    state: RepositoryState,
    snapshots: SnapshotDependencies,
    prospective: ProspectiveDependencies
) {
    const context: MutationContext = { state, snapshots, prospective };
    return {
        publicOperations: {
            createProject: (name: string): DocId => createProject(context, name),
            createChildDoc: (docId: DocId, snapshotTransaction?: object): DocId =>
                createChildDoc(context, docId, snapshotTransaction),
            insertDoc: (docId: DocId, doc: Doc<unknown>, snapshotTransaction?: object): void =>
                insertDoc(context, docId, doc, snapshotTransaction),
            publishDocumentChanges: (docIds: readonly DocId[]): void => publishDocumentChanges(context, docIds),
            replaceDoc: (id: DocId, doc: Doc<unknown>, snapshotTransaction?: object): void =>
                replaceDoc(context, id, doc, snapshotTransaction),
            replaceRootPreservingLivePlayback: (doc: Doc<unknown>, snapshotTransaction?: object): void =>
                replaceRootPreservingLivePlayback(context, doc, snapshotTransaction),
            replaceRootContentPreservingIdentity: (doc: Doc<unknown>, snapshotTransaction?: object): void =>
                replaceRootContentPreservingIdentity(context, doc, snapshotTransaction),
            replaceDocInLineage: (id: DocId, doc: Doc<unknown>, snapshotTransaction?: object): void =>
                replaceDocInLineage(context, id, doc, snapshotTransaction),
            mergeRemoteDoc: (id: DocId, binary: Uint8Array, snapshotTransaction?: object): void =>
                mergeRemoteDoc(context, id, binary, snapshotTransaction),
            removeDoc: (id: DocId, snapshotTransaction?: object): void => removeDoc(context, id, snapshotTransaction),
            reset: (): void => reset(context),
        },
        changeDocument: <TDoc = AnyDoc>(input: ChangeDocumentInput<TDoc>): void => changeDocument(context, input),
    };
}
