import { type ChangeFn, type Doc, type Heads, change, clone, free, getActorId, getHeads } from '@automerge/automerge';

import { getCurrentAutomergeStorageMutationOwner } from '#/infra/store/storage/createAutomergeStorage';

import { type DocId } from '../../models/CrdtDocumentTypes';
import { BOUNDED_NATIVE_SEQUENCE_POLICY } from '../../models/ProspectiveMutationWorkerProtocol';

import { type ProspectiveCloneHandle, createProspectiveClone } from './prospectiveClone';
import { type PublishMutationInput, type RepositoryState, repositoryState } from './repositoryState';
import { type SnapshotTransaction, snapshotTransactions } from './snapshotTransactions';
import {
    type AnyDoc,
    type CloneProspectiveMutationInput,
    type PreparedProspectiveMutation,
    type ProspectiveAuthority,
    type ProspectiveValidation,
} from './types';

type SnapshotDependencies = {
    readonly captureBeforeMutation: (id: DocId, snapshotTransaction?: object) => void;
    readonly isMutationBlockedBySnapshotTransaction: (id: DocId, snapshotTransaction?: object) => boolean;
    readonly readActiveTransaction: () => SnapshotTransaction | null;
};

type ProspectiveContext = {
    readonly state: RepositoryState;
    readonly snapshots: SnapshotDependencies;
    readonly preparedCandidates: WeakSet<object>;
};

export type ChangeWithValidationInput<TDoc> = {
    readonly id: DocId;
    readonly doc: Doc<TDoc>;
    readonly changeFn: ChangeFn<TDoc>;
    readonly message: string | undefined;
    readonly snapshotTransaction: object | undefined;
    readonly validation: ProspectiveValidation<TDoc>;
};

export type ValidatedChange<TDoc> = {
    readonly previousHeads: Heads;
    readonly updated: Doc<TDoc>;
};

export type PublishPreparedInput<TDoc> = {
    readonly id: DocId;
    readonly message: string | undefined;
    readonly snapshotTransaction: object | undefined;
    readonly localSlots: readonly string[] | undefined;
    readonly validation: ProspectiveValidation<TDoc>;
};

function isBoundedNativePreparationPolicy(value: unknown): value is typeof BOUNDED_NATIVE_SEQUENCE_POLICY {
    return value === BOUNDED_NATIVE_SEQUENCE_POLICY;
}

function applyChangeMessage<TDoc>(doc: Doc<TDoc>, changeFn: ChangeFn<TDoc>, message: string | undefined): Doc<TDoc> {
    if (message) {
        return change(doc, { message }, changeFn);
    }
    return change(doc, changeFn);
}

function captureProspectiveAuthority<TDoc>(
    context: ProspectiveContext,
    id: DocId,
    doc: Doc<TDoc>,
    snapshotTransaction?: object
): ProspectiveAuthority {
    const { state, snapshots } = context;
    const identityEpoch = state.documentIdentityEpoch;
    const rootIdentityEpoch = state.rootIdentityEpoch;
    const mutationEpoch = state.mutationEpoch;
    const owner = getCurrentAutomergeStorageMutationOwner();
    const transaction = snapshots.readActiveTransaction();
    function hasCurrentIdentity(): boolean {
        return (
            state.docs.get(id) === doc &&
            state.documentIdentityEpoch === identityEpoch &&
            state.rootIdentityEpoch === rootIdentityEpoch &&
            state.mutationEpoch === mutationEpoch &&
            snapshots.readActiveTransaction() === transaction
        );
    }
    function isCurrent(): boolean {
        return hasCurrentIdentity() && !snapshots.isMutationBlockedBySnapshotTransaction(id, snapshotTransaction);
    }
    function assertCurrent(): void {
        if (!hasCurrentIdentity() || getCurrentAutomergeStorageMutationOwner() !== owner) {
            throw new Error('[AutomergeRepository] Document authority changed during prospective validation');
        }
        if (snapshots.isMutationBlockedBySnapshotTransaction(id, snapshotTransaction)) {
            throw snapshotTransactions.createSnapshotTransactionOverlapError(id);
        }
    }
    return { isCurrent, assertCurrent };
}

function changeWithValidation<TDoc>(
    context: ProspectiveContext,
    input: ChangeWithValidationInput<TDoc>
): ValidatedChange<TDoc> {
    const previousHeads = getHeads(input.doc);
    const authority = captureProspectiveAuthority(context, input.id, input.doc, input.snapshotTransaction);
    authority.assertCurrent();
    // The original stays writable on refusal. Continue its actual actor's
    // sequence only when this independently backed candidate is installed.
    const candidate = clone(input.doc, { actor: getActorId(input.doc) });
    try {
        const updated = applyChangeMessage(candidate, input.changeFn, input.message);
        authority.assertCurrent();
        input.validation.validateDocument(updated);
        authority.assertCurrent();
        input.validation.beforePublication();
        authority.assertCurrent();
        context.snapshots.captureBeforeMutation(input.id, input.snapshotTransaction);
        return { previousHeads, updated };
    } catch (error) {
        free(candidate);
        throw error;
    }
}

function publishPreparedCandidate<TDoc>(context: ProspectiveContext, input: PublishPreparedInput<TDoc>): void {
    const prepared: PreparedProspectiveMutation<TDoc> | undefined = input.validation.preparedCandidate;
    if (!prepared) {
        return;
    }
    prepared.publish({
        id: input.id,
        message: input.message,
        snapshotTransaction: input.snapshotTransaction,
        localSlots: input.localSlots,
        validation: input.validation,
        preparedCandidateChangeFn: input.validation.preparedCandidateChangeFn,
    });
}

function hasPreparedCandidate(context: ProspectiveContext, candidate: object): boolean {
    return context.preparedCandidates.has(candidate);
}

function publishRepositoryMutation<TDoc>(context: ProspectiveContext, input: PublishMutationInput<TDoc>): void {
    repositoryState.publishMutation(context.state, input);
}

function cloneMutation<TDoc = AnyDoc>(
    context: ProspectiveContext,
    input: CloneProspectiveMutationInput<TDoc>
): ProspectiveCloneHandle<TDoc> {
    if (input.preparationOptions && !isBoundedNativePreparationPolicy(input.preparationOptions.preparationPolicy)) {
        throw new Error('Unsupported native preparation policy');
    }
    if (input.preparationOptions && !input.canonicalMutation) {
        throw new Error('Native sequence preparation requires a canonical slot');
    }
    const doc = context.state.docs.get(input.id) as Doc<TDoc> | undefined;
    if (!doc) {
        throw new Error(`Document not found: ${input.id}`);
    }
    const authority = captureProspectiveAuthority(context, input.id, doc, input.snapshotTransaction);
    authority.assertCurrent();
    return createProspectiveClone({
        input,
        doc,
        authority,
        dependencies: {
            captureBeforeMutation: context.snapshots.captureBeforeMutation,
            publishMutation: <TPublished>(publishInput: PublishMutationInput<TPublished>): void => {
                publishRepositoryMutation(context, publishInput);
            },
            preparedCandidates: context.preparedCandidates,
        },
    });
}

export function createProspectiveMutations(state: RepositoryState, snapshots: SnapshotDependencies) {
    const context: ProspectiveContext = {
        state,
        snapshots,
        preparedCandidates: new WeakSet<object>(),
    };
    return {
        cloneMutation: <TDoc = AnyDoc>(input: CloneProspectiveMutationInput<TDoc>): ProspectiveCloneHandle<TDoc> =>
            cloneMutation(context, input),
        changeWithValidation: <TDoc>(input: ChangeWithValidationInput<TDoc>): ValidatedChange<TDoc> =>
            changeWithValidation(context, input),
        publishPreparedCandidate: <TDoc>(input: PublishPreparedInput<TDoc>): void =>
            publishPreparedCandidate(context, input),
        hasPreparedCandidate: (candidate: object): boolean => hasPreparedCandidate(context, candidate),
    };
}
