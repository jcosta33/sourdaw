import { type ChangeFn, type Doc } from '@automerge/automerge';

import { type CanonicalStorageSlotMutation } from '#/infra/store/storage/applyCanonicalStorageSlotMutation';
import { type AutomergeStoragePreparationOptions } from '#/infra/store/storage/createAutomergeStorage';

import { type DocId } from '../../models/CrdtDocumentTypes';

export type AnyDoc = Record<string, unknown>;

export type DecodedBundle = {
    documents: Map<DocId, Doc<AnyDoc>>;
    rootId: DocId;
    /** True when the CRDT worker produced these documents and kept them as its replica. */
    decodedByWorker: boolean;
    unreadableDocIds?: readonly DocId[];
};

export type OwnedDocumentPublication = {
    readonly docId: DocId;
    readonly heads: readonly string[];
};

/** Callback invoked after any document change for projection. */
/**
 * Change listener. The optional `docId` is a hint: when present, only that
 * document changed; when absent, the caller modified multiple documents
 * (bulk load / merge / snapshot) and the listener must re-sync everything.
 * Consumers use the hint to narrow per-doc work (§138.1).
 */
/**
 * Extra narrowing for a change that a local CRDT-backed store performed
 * (audit CC-1). `localSlots` names the exact document keys the storage adapter
 * wrote, and its presence marks the change as locally originated — the writing
 * adapter already holds the truth for those slots, so the projection bridge can
 * skip re-reading them. Document-origin changes (sync, merge, load, snapshot
 * restore) never carry it and stay a full re-projection.
 */
export type CrdtChangeHint = {
    readonly localSlots: readonly string[];
};

export type ChangeListener = (docId?: DocId, hint?: CrdtChangeHint) => void;

export type ActiveRootInstallation =
    | {
          readonly kind: 'installed';
          readonly document: Doc<Record<string, unknown>> | undefined;
          /** The installed content is a continuity copy of the previous root, such as a fork or its rollback. */
          readonly preservesLivePlayback?: boolean;
      }
    | { readonly kind: 'reset' };

export type RootInstallationListener = (installation: ActiveRootInstallation) => void;

export type ProspectiveValidation<TDoc> = {
    validateDocument: (document: Doc<TDoc>) => void;
    beforePublication: () => void;
    /** Nonthrowing acknowledgement of actual installation, before publication observers run. */
    onPublished: () => void;
    preparedCandidate?: PreparedProspectiveMutation<TDoc>;
    /** Late co-committed mutations applied to the private prepared candidate before validation. */
    preparedCandidateChangeFn?: ChangeFn<TDoc>;
};

export type PreparedProspectiveMutation<TDoc> = {
    isCurrent(): boolean;
    discard(): void;
    publish(input: {
        id: DocId;
        message: string | undefined;
        snapshotTransaction: object | undefined;
        localSlots: readonly string[] | undefined;
        validation: ProspectiveValidation<TDoc>;
        preparedCandidateChangeFn?: ChangeFn<TDoc>;
    }): void;
};

/** Authority snapshot captured before a prospective mutation may publish. */
export type ProspectiveAuthority = {
    isCurrent(): boolean;
    assertCurrent(): void;
};

export type CloneProspectiveMutationInput<TDoc> = {
    readonly id: DocId;
    readonly changeFn: ChangeFn<TDoc>;
    readonly message: string | undefined;
    readonly snapshotTransaction: object | undefined;
    readonly localSlots: readonly string[] | undefined;
    readonly canonicalMutation: CanonicalStorageSlotMutation | undefined;
    readonly preparationOptions: AutomergeStoragePreparationOptions | undefined;
};
