import { createAutomergeStorageChangeFn } from './automergeStorageCommitChange';
import {
    AutomergeStorageFlushError,
    AutomergeStorageSnapshotTransactionBlockedError,
    AutomergeStorageTransactionValidationError,
    AutomergeStorageWriteConflictError,
} from './automergeStorageErrors';
import {
    type AutomergeStorageCommitOutcome,
    type AutomergeStorageDocumentValidator,
    type AutomergeStorageMutationInput,
    type AutomergeStorageMutableDoc,
    type AutomergeStoragePort,
    type AutomergeStoragePortMutationInput,
    type AutomergeStorageRuntimeState,
    type ClaimedAutomergeStorageWrite,
    type PendingAutomergeStorageWrite,
} from './automergeStorageProtocolTypes';

type FlushAccumulator = {
    firstError: unknown;
    committedDocumentCount: number;
    validatedDocumentIds: Set<string>;
};

type FlushOwnerWritesContext = {
    state: AutomergeStorageRuntimeState;
    documentValidators: ReadonlyMap<string, AutomergeStorageDocumentValidator>;
    attributeMutationsTo: object | undefined;
    publicationMetadata: ReadonlyMap<string, readonly unknown[]>;
    beforeMutationValidators: ReadonlyMap<string, AutomergeStorageDocumentValidator>;
};

type OwnerWritePreparation = {
    mutations: AutomergeStorageMutationInput[];
    abandonedWrites: ClaimedAutomergeStorageWrite[];
    preparationFailed: boolean;
    preparationUnavailable: boolean;
};

type PreparedMutationReuse = {
    preparedCandidate: object | undefined;
    preparedCandidateChangeFn: ((doc: AutomergeStorageMutableDoc) => void) | undefined;
};

type CommitAutomergeStorageMutationsInput = {
    state: AutomergeStorageRuntimeState;
    mutations: readonly AutomergeStorageMutationInput[];
    owner: object | undefined;
    validateDocument?: AutomergeStorageDocumentValidator;
    publicationMetadata?: readonly unknown[];
    beforeMutation?: AutomergeStorageDocumentValidator;
};

type FlushMatchingAutomergeStorageWritesInput = {
    state: AutomergeStorageRuntimeState;
    matches: (pending: PendingAutomergeStorageWrite) => boolean;
    documentValidators?: ReadonlyMap<string, AutomergeStorageDocumentValidator>;
    attributeMutationsTo?: object;
    publicationMetadata?: ReadonlyMap<string, readonly unknown[]>;
    beforeMutationValidators?: ReadonlyMap<string, AutomergeStorageDocumentValidator>;
};

type BuildAutomergeStoragePortMutationInput = {
    firstMutation: AutomergeStorageMutationInput;
    mutations: readonly AutomergeStorageMutationInput[];
    changedKeys: string[];
    message: string | undefined;
    beforeMutation: AutomergeStorageDocumentValidator | undefined;
    validatesMaterialized: boolean;
    finishApplication: () => void;
    application: { appliedChangeFn: boolean };
    validateDocument: AutomergeStorageDocumentValidator | undefined;
    publicationMetadata: readonly unknown[] | undefined;
};

type ExecuteValidatedAutomergeCommitInput = {
    port: AutomergeStoragePort;
    mutateDocValidated: NonNullable<AutomergeStoragePort['mutateDocValidated']>;
    input: AutomergeStoragePortMutationInput;
    validateDocument: AutomergeStorageDocumentValidator;
    finishApplication: () => void;
    application: { appliedChangeFn: boolean };
    preparedCandidate: object | undefined;
    preparedCandidateChangeFn: ((doc: AutomergeStorageMutableDoc) => void) | undefined;
};

export function runAutomergeStorageMutationOwner<Result>(
    state: AutomergeStorageRuntimeState,
    owner: object | undefined,
    callback: () => Result
): Result {
    const previousProvenance = state.mutationProvenance;
    state.mutationProvenance = { owner };
    try {
        return callback();
    } finally {
        state.mutationProvenance = previousProvenance;
    }
}

/** One Automerge change is the atomic commit boundary for keys sharing a document and owner. */
export function commitAutomergeStorageMutations(
    input: CommitAutomergeStorageMutationsInput
): AutomergeStorageCommitOutcome {
    const { state, mutations, owner, validateDocument, publicationMetadata, beforeMutation } = input;
    const firstMutation = mutations[0];
    if (!firstMutation) {
        return { status: 'committed' };
    }

    const port = state.port;
    if (!port) {
        return { status: 'committed' };
    }

    const message = mutations.find((mutation) => mutation.message !== undefined)?.message;
    const changedKeys = [...new Set(mutations.map((mutation) => mutation.key))];
    // Written by the callback `mutateDoc` invokes synchronously, and read after
    // it throws. It is a property rather than a plain `let` because TypeScript's
    // control-flow analysis does not model the write through the callback and
    // narrows a local to `false` for the whole catch below.
    const application = { appliedChangeFn: false };
    const mutateDocValidated = validateDocument ? port.mutateDocValidated : undefined;
    const finishApplication = (): void => {
        for (const mutation of mutations) {
            if (mutation.isCurrent && !mutation.isCurrent()) {
                throw new Error('Automerge storage execution was invalidated during publication');
            }
        }
        for (const mutation of mutations) {
            mutation.didApply?.();
        }
    };
    return runAutomergeStorageMutationOwner(state, owner, () => {
        try {
            const input = buildAutomergeStoragePortMutationInput({
                firstMutation,
                mutations,
                changedKeys,
                message,
                beforeMutation,
                validatesMaterialized: mutateDocValidated !== undefined,
                finishApplication,
                application,
                validateDocument,
                publicationMetadata,
            });
            if (validateDocument && mutateDocValidated) {
                const reuse = resolvePreparedMutationReuse({
                    mutations,
                    port,
                    owner,
                    validateDocument,
                    publicationMetadata,
                });
                executeValidatedAutomergeCommit({
                    port,
                    mutateDocValidated,
                    input,
                    validateDocument,
                    finishApplication,
                    application,
                    ...reuse,
                });
            } else {
                port.mutateDoc(input);
            }
        } catch (error) {
            if (application.appliedChangeFn) {
                return { status: 'ambiguous', error };
            }
            return { status: 'rolled-back', error };
        }

        return { status: 'committed' };
    });
}

function buildAutomergeStoragePortMutationInput(
    input: BuildAutomergeStoragePortMutationInput
): AutomergeStoragePortMutationInput {
    return {
        docId: input.firstMutation.docId,
        beforeChange: createBeforeMutationValidator(input.beforeMutation),
        changedKeys: input.changedKeys,
        changeFn: createAutomergeStorageChangeFn({
            mutations: input.mutations,
            validatesMaterialized: input.validatesMaterialized,
            finishApplication: () => {
                input.finishApplication();
                input.application.appliedChangeFn = true;
            },
            validateDocument: input.validateDocument,
            publicationMetadata: input.publicationMetadata,
        }),
        message: input.message,
        snapshotTransaction: input.firstMutation.snapshotTransaction,
    };
}

function createBeforeMutationValidator(
    beforeMutation: AutomergeStorageDocumentValidator | undefined
): AutomergeStoragePortMutationInput['beforeChange'] {
    if (!beforeMutation) {
        return undefined;
    }
    return (document) => {
        const reason = beforeMutation(document);
        if (reason) {
            throw new AutomergeStorageTransactionValidationError(reason);
        }
    };
}

function executeValidatedAutomergeCommit(input: ExecuteValidatedAutomergeCommitInput): void {
    const validatedInput: Parameters<typeof input.mutateDocValidated>[0] = {
        ...input.input,
        validateDocument: (document) => {
            const failure = input.validateDocument(document);
            if (failure) {
                throw new AutomergeStorageTransactionValidationError(failure);
            }
        },
        beforePublication: input.finishApplication,
        onPublished: () => {
            input.application.appliedChangeFn = true;
            if (input.preparedCandidate === undefined) {
                return;
            }
            const installed = performance.now();
            performance.measure('automerge-storage-prepared-publication', { start: installed, end: installed });
            performance.clearMeasures('automerge-storage-prepared-publication');
        },
    };
    if (input.preparedCandidate !== undefined) {
        validatedInput.preparedCandidate = input.preparedCandidate;
        if (input.preparedCandidateChangeFn) {
            validatedInput.preparedCandidateChangeFn = input.preparedCandidateChangeFn;
        }
    }
    input.mutateDocValidated.call(input.port, validatedInput);
    if (!input.application.appliedChangeFn) {
        throw new Error('Validated Automerge mutation did not acknowledge publication');
    }
}

function resolvePreparedMutationReuse(input: {
    mutations: readonly AutomergeStorageMutationInput[];
    port: AutomergeStoragePort;
    owner: object | undefined;
    validateDocument: AutomergeStorageDocumentValidator;
    publicationMetadata: readonly unknown[] | undefined;
}): PreparedMutationReuse {
    const preparedMutations = input.mutations.filter((mutation) => mutation.prepared);
    if (preparedMutations.length !== 1) {
        // Reuse admits exactly one prepared primary change; several is a race, not a bundle.
        for (const mutation of preparedMutations) {
            mutation.prepared?.candidate.discard();
        }
        return { preparedCandidate: undefined, preparedCandidateChangeFn: undefined };
    }
    const prepared = preparedMutations[0]?.prepared;
    if (!prepared) {
        return { preparedCandidate: undefined, preparedCandidateChangeFn: undefined };
    }
    // A changed authority is a real refusal, never a reason to conceal the race with recomputation.
    if (prepared.port !== input.port || !prepared.candidate.isCurrent()) {
        throw new Error('Prepared Automerge mutation authority changed before publication');
    }
    if (prepared.owner !== input.owner || input.publicationMetadata !== undefined || !prepared.matches()) {
        prepared.candidate.discard();
        return { preparedCandidate: undefined, preparedCandidateChangeFn: undefined };
    }
    let preparedCandidateChangeFn: ((doc: AutomergeStorageMutableDoc) => void) | undefined;
    if (input.mutations.length > 1) {
        const preparedMutation = preparedMutations[0];
        const supplementalMutations = input.mutations.filter((mutation) => mutation !== preparedMutation);
        preparedCandidateChangeFn = createAutomergeStorageChangeFn({
            mutations: supplementalMutations,
            validatesMaterialized: true,
            finishApplication: () => undefined,
            validateDocument: input.validateDocument,
        });
    }
    return { preparedCandidate: prepared.candidate.token, preparedCandidateChangeFn };
}

export function flushMatchingAutomergeStorageWrites(input: FlushMatchingAutomergeStorageWritesInput): void {
    const {
        state,
        matches,
        documentValidators = new Map(),
        attributeMutationsTo,
        publicationMetadata = new Map(),
        beforeMutationValidators = new Map(),
    } = input;
    const accumulator: FlushAccumulator = {
        firstError: undefined,
        committedDocumentCount: 0,
        validatedDocumentIds: new Set(),
    };

    const selectedWrites = Array.from(state.pendingWrites).filter(
        (pending) => matches(pending) && !state.openCommitOwners.has(pending.commitOwner)
    );
    const port = state.port;
    for (const pending of selectedWrites) {
        if (port?.isMutationBlockedBySnapshotTransaction?.(pending.docId, pending.snapshotTransaction)) {
            throw new AutomergeStorageSnapshotTransactionBlockedError(pending.docId);
        }
    }

    const { claims, groups } = claimPendingWritesForFlush(selectedWrites);
    const context: FlushOwnerWritesContext = {
        state,
        documentValidators,
        attributeMutationsTo,
        publicationMetadata,
        beforeMutationValidators,
    };

    try {
        for (const [docId, ownerGroups] of groups) {
            for (const writes of ownerGroups.values()) {
                flushOwnerWriteGroup(context, accumulator, docId, writes);
            }
        }

        validateUncommittedDocuments(context, accumulator);
        if (accumulator.firstError !== undefined) {
            throw new AutomergeStorageFlushError(accumulator.firstError, accumulator.committedDocumentCount);
        }
    } finally {
        for (const claim of claims) {
            claim.releaseClaim();
        }
    }
}

function claimPendingWritesForFlush(selectedWrites: readonly PendingAutomergeStorageWrite[]): {
    claims: ClaimedAutomergeStorageWrite[];
    groups: Map<string, Map<object, ClaimedAutomergeStorageWrite[]>>;
} {
    const groups = new Map<string, Map<object, ClaimedAutomergeStorageWrite[]>>();
    const claims: ClaimedAutomergeStorageWrite[] = [];
    for (const pending of selectedWrites) {
        const claim = pending.claim();
        if (!claim) {
            continue;
        }
        claims.push(claim);

        let ownerGroups = groups.get(claim.docId);
        if (!ownerGroups) {
            ownerGroups = new Map();
            groups.set(claim.docId, ownerGroups);
        }

        const ownerWrites = ownerGroups.get(claim.commitOwner);
        if (ownerWrites) {
            ownerWrites.push(claim);
        } else {
            ownerGroups.set(claim.commitOwner, [claim]);
        }
    }
    return { claims, groups };
}

function flushOwnerWriteGroup(
    context: FlushOwnerWritesContext,
    accumulator: FlushAccumulator,
    docId: string,
    writes: readonly ClaimedAutomergeStorageWrite[]
): void {
    const firstWrite = writes[0];
    if (!firstWrite) {
        return;
    }
    const prepared = prepareOwnerWriteGroup(writes, accumulator);
    if (settlePreparedOwnerWrites(writes, prepared)) {
        return;
    }

    const outcome = commitAutomergeStorageMutations({
        state: context.state,
        mutations: prepared.mutations,
        owner: firstWrite.scoped ? firstWrite.commitOwner : context.attributeMutationsTo,
        validateDocument: context.documentValidators.get(docId),
        publicationMetadata: context.publicationMetadata.get(docId),
        beforeMutation: context.beforeMutationValidators.get(docId),
    });
    if (context.documentValidators.has(docId)) {
        accumulator.validatedDocumentIds.add(docId);
    }
    applyOwnerWriteOutcome(writes, outcome, accumulator);
}

function settlePreparedOwnerWrites(
    writes: readonly ClaimedAutomergeStorageWrite[],
    prepared: OwnerWritePreparation
): boolean {
    if (prepared.preparationFailed) {
        // Audit CC-7 — `prepare()` already cancelled each write's animation frame, and nothing re-arms it. Leaving the group pending kept it in the write set forever with a dead frame: the owner slot stayed occupied, so every later set() reused it without scheduling a flush and the adapter silently stopped persisting. Abort instead — the value could not be serialized, so it can never reach the document, and the cache must fall back to the last committed value rather than keep serving a write that will never land. The collected error still propagates to the caller below.
        for (const write of writes) {
            write.abort();
        }
        return true;
    }
    if (prepared.preparationUnavailable) {
        // The group is atomic, so one unpreparable write blocks all of them. Each write still takes the terminal its own preparation earned: an abandoned value is rolled back (audit CC-5), while a write merely blocked by a sibling — or waiting for the CRDT port — keeps its optimistic value.
        const abandoned = new Set(prepared.abandonedWrites);
        for (const write of writes) {
            if (abandoned.has(write)) {
                write.abort();
                continue;
            }
            write.didDefer();
        }
        return true;
    }
    if (!writes.some((write) => !write.isCurrent())) {
        return false;
    }
    for (const write of writes) {
        write.didDefer();
    }
    return true;
}

function applyOwnerWriteOutcome(
    writes: readonly ClaimedAutomergeStorageWrite[],
    outcome: AutomergeStorageCommitOutcome,
    accumulator: FlushAccumulator
): void {
    if (outcome.status === 'rolled-back') {
        // Nothing reached the document, so this group did not commit and must not make a later document's failure look like a partial commit. A slot validator that refuses before writing reaches the caller as its own error rather than as "transaction committed", which would say the opposite of what happened.
        handleRolledBackOwnerWrites(writes, outcome.error, accumulator);
        return;
    }

    // Both remaining outcomes moved the document.
    accumulator.committedDocumentCount += 1;
    if (outcome.status === 'ambiguous') {
        // `changeFn` completed before the failure, so the change is published and the durable terminal cannot be taken back — even for the first document.
        accumulator.firstError ??= outcome.error;
    }

    for (const write of writes) {
        try {
            write.didCommit();
        } catch (error) {
            accumulator.firstError ??= error;
            write.abort();
        }
    }
}

function prepareOwnerWriteGroup(
    writes: readonly ClaimedAutomergeStorageWrite[],
    accumulator: FlushAccumulator
): OwnerWritePreparation {
    const mutations: AutomergeStorageMutationInput[] = [];
    const abandonedWrites: ClaimedAutomergeStorageWrite[] = [];
    let preparationFailed = false;
    let preparationUnavailable = false;
    for (const write of writes) {
        try {
            const preparation = write.prepare();
            if (preparation.status === 'ready') {
                if (!write.isCurrent()) {
                    preparationUnavailable = true;
                    continue;
                }
                mutations.push(preparation.mutation);
                continue;
            }
            preparationUnavailable = true;
            if (preparation.status === 'abandon') {
                abandonedWrites.push(write);
            }
        } catch (error) {
            preparationFailed = true;
            accumulator.firstError ??= error;
        }
    }
    return { mutations, abandonedWrites, preparationFailed, preparationUnavailable };
}

function handleRolledBackOwnerWrites(
    writes: readonly ClaimedAutomergeStorageWrite[],
    error: unknown,
    accumulator: FlushAccumulator
): void {
    accumulator.firstError ??= error;
    if (!(error instanceof AutomergeStorageWriteConflictError)) {
        return;
    }
    for (const write of writes) {
        try {
            write.didConflict();
        } catch (conflictError) {
            accumulator.firstError ??= conflictError;
        }
    }
    for (const write of writes) {
        try {
            write.abort();
        } catch (abortError) {
            accumulator.firstError ??= abortError;
        }
    }
}

function validateUncommittedDocuments(context: FlushOwnerWritesContext, accumulator: FlushAccumulator): void {
    const port = context.state.port;
    for (const [docId, validateDocument] of context.documentValidators) {
        if (accumulator.validatedDocumentIds.has(docId)) {
            continue;
        }
        const error = uncommittedDocumentError(
            port,
            docId,
            validateDocument,
            context.beforeMutationValidators.get(docId)
        );
        if (error !== undefined) {
            accumulator.firstError ??= error;
        }
    }
}

function uncommittedDocumentError(
    port: AutomergeStorageRuntimeState['port'],
    docId: string,
    validateDocument: AutomergeStorageDocumentValidator,
    beforeMutation: AutomergeStorageDocumentValidator | undefined
): unknown {
    try {
        const document = port?.getDoc(docId);
        const beforeFailure = beforeMutation?.(document ?? {}) ?? null;
        const validationFailure = beforeFailure ?? validateDocument(document ?? {});
        if (validationFailure) {
            return new AutomergeStorageTransactionValidationError(validationFailure);
        }
        return undefined;
    } catch (error) {
        return error;
    }
}

export function flushAutomergeStorageWriteOwner(
    state: AutomergeStorageRuntimeState,
    write: PendingAutomergeStorageWrite,
    attributeMutationsTo?: object
): void {
    flushMatchingAutomergeStorageWrites({
        state,
        matches: (pending) =>
            pending.commitOwner === write.commitOwner && pending.snapshotTransaction === write.snapshotTransaction,
        attributeMutationsTo,
    });
}
