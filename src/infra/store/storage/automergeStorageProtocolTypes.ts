import type { CanonicalStorageSlotMutation } from './applyCanonicalStorageSlotMutation';

type AutomergeStorageDocId = string;
export const AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY = '_storagePublicationEvidence';

/**
 * Caps re-entrant pending-write rebase passes so cascading `projectLocalState`
 * or `guardInboundValue` feedback loops always terminate cleanly.
 */
export const MAX_PENDING_REBASE_PASSES = 16;

export type AutomergeStorageReadableDoc = {
    readonly [key: string]: unknown;
};

export type AutomergeStorageMutableDoc = {
    [key: string]: unknown;
};

export type AutomergeStorageMutationInput = {
    docId: AutomergeStorageDocId;
    /** The document slot this mutation writes. Wire format — never renamed. */
    key: string;
    changeFn: (doc: AutomergeStorageMutableDoc) => void;
    message?: string;
    snapshotTransaction?: object;
    didApply?: () => void;
    isCurrent?: () => boolean;
    prepared?: PreparedStorageReuse;
};

/**
 * One coalesced document write. `changedKeys` names every slot the change
 * touches so the projection bridge can re-project just those slots instead of
 * every root store (audit CC-1).
 */
export type AutomergeStoragePortMutationInput = {
    docId: AutomergeStorageDocId;
    /** Invoke against published truth immediately before opening the atomic change. */
    beforeChange?: (document: AutomergeStorageReadableDoc) => void;
    changedKeys: readonly string[];
    changeFn: (doc: AutomergeStorageMutableDoc) => void;
    message?: string;
    snapshotTransaction?: object;
    canonicalMutation?: CanonicalStorageSlotMutation;
    preparationOptions?: AutomergeStoragePreparationOptions;
};

export type PreparedStorageCandidate = {
    readonly token: object;
    isCurrent(): boolean;
    discard(): void;
};
export type PreparedStorageClone = {
    requestMaterialization?(signal: AbortSignal): Promise<void>;
    isCurrent(): boolean;
    materialize(): PreparedStorageCandidate;
    discard(): void;
};
export type PreparedStorageReuse = {
    readonly candidate: PreparedStorageCandidate;
    readonly owner: object;
    readonly port: AutomergeStoragePort;
    matches(): boolean;
};
export type PreparedStorageSet = {
    readonly requestMaterialization?: (signal: AbortSignal) => Promise<void>;
    isCurrent(): boolean;
    clone(): void;
    materialize(): void;
    stage(): boolean;
    discard(): void;
};

export type AutomergeStoragePort = {
    getSemanticMessage?(): string | undefined;
    hasDoc(docId: AutomergeStorageDocId): boolean;
    getDoc(docId: AutomergeStorageDocId): AutomergeStorageReadableDoc | undefined;
    /**
     * Current document version identity. When it has not moved since the last
     * hydrate the slot cannot have changed, so hydrate can skip its
     * `JSON.stringify` compare entirely (audit CC-1).
     */
    getDocHeads?(docId: AutomergeStorageDocId): readonly string[] | undefined;
    /** Whether the repository's active snapshot fence refuses this exact mutation identity. */
    isMutationBlockedBySnapshotTransaction?(docId: AutomergeStorageDocId, snapshotTransaction?: object): boolean;
    /**
     * Apply `changeFn` to the document at `docId`.
     *
     * **Durability contract the flush path relies on.** `changeFn` must run
     * inside an all-or-nothing document transaction: if it throws, the document
     * is left exactly as it was. The only production port
     * (`registerCrdtStorageRuntime` → `automergeRepository.changeDoc`) satisfies
     * this because Automerge's `change()` rolls its transaction back and
     * rethrows when the callback throws, and the repository publishes the
     * returned document only once `change()` has returned.
     *
     * A throw raised *after* `changeFn` returns is therefore the one case where
     * durability is genuinely unknown — by then the new document is published
     * and whatever failed next (listener notification, sync fan-out) ran on
     * committed truth. `flushMatchingAutomergeStorageWrites` treats exactly that
     * case as committed.
     */
    mutateDoc(input: AutomergeStoragePortMutationInput): void;
    /** Validate the exact materialized candidate before publication, acknowledging only its installation. */
    mutateDocValidated?(
        input: AutomergeStoragePortMutationInput & {
            validateDocument: (document: AutomergeStorageReadableDoc) => void;
            beforePublication: () => void;
            onPublished: () => void;
            preparedCandidate?: object;
            /**
             * Late mutations co-committed with the prepared primary change. The
             * runtime applies it to the private prepared candidate after the
             * primary change, so the expensive prepared write is not recomputed.
             */
            preparedCandidateChangeFn?: (doc: AutomergeStorageMutableDoc) => void;
        }
    ): void;
    cloneDocForMutation?(input: AutomergeStoragePortMutationInput): PreparedStorageClone;
    waitForSnapshotTransaction?(snapshotTransaction?: object): Promise<void>;
};

export type AutomergeStoragePreparationOptions = {
    readonly preparationPolicy: 'bounded-native-sequence-v1';
    /** Map-key path relative to the prepared slot, supplied by the local write owner. */
    readonly ownedPath: readonly [string, ...string[]];
};

/**
 * Why a pending write cannot be committed right now. Audit CC-5 — `prepare()`
 * used to answer this with a bare null, which conflated two opposite
 * situations and forced the single `didDiscard` terminal to guess:
 *
 * - `abandon` — the value is not truth. Either a newer committed value already
 *   superseded it, or the document it targets is gone. The cache must fall
 *   back to the last committed value, exactly like an abort.
 * - `defer` — there is no document authority yet (the CRDT port is not wired).
 *   Nothing has ever committed, so the optimistic value is the only state the
 *   app has; drop the write but keep the value visible by retaining it as the
 *   effective committed baseline (issue #4109), where it survives later
 *   recomputes until a genuine commit, hydrate, or projection reset supersedes
 *   it. It stays a cache-level fallback and is never written through the port.
 */
export type PendingWritePreparation =
    | { readonly status: 'ready'; readonly mutation: AutomergeStorageMutationInput }
    | { readonly status: 'abandon' }
    | { readonly status: 'defer' };

export type PendingAutomergeStorageWrite = {
    readonly abort: () => void;
    readonly commitOwner: object;
    readonly didDefer: () => void;
    readonly docId: AutomergeStorageDocId;
    /**
     * Fingerprint of the durable value this pending write would carry, or
     * `null` when its durable projection still equals its base. A transient
     * store field can be set without scheduling a durable change.
     */
    readonly readDurableWitness: () => string | null;
    /**
     * The storage backend was swapped underneath this write. The presence
     * snapshot described the outgoing backend's document, so it is dropped —
     * no stale snapshot may vouch for a document that no longer exists — and
     * the flush base is marked unknown, so the next flush writes the full
     * value and decides no absence against a document it never saw. The
     * pending's base itself stands: it is the provenance the three-way rebase
     * attributes this writer's delta with, and destroying it would recast
     * absorbed document content as this writer's edit. Writes buffered before
     * any port existed keep the deferred-baseline contract (#4109) instead.
     */
    readonly notePortChange?: () => void;
    readonly scoped: boolean;
    readonly snapshotTransaction: object | undefined;
    readonly claim: () => ClaimedAutomergeStorageWrite | null;
};

export type ClaimedAutomergeStorageWrite = Omit<PendingAutomergeStorageWrite, 'claim' | 'readDurableWitness'> & {
    readonly didCommit: () => void;
    readonly didCommitSameHeads?: () => boolean;
    readonly didConflict: () => void;
    readonly isCurrent: () => boolean;
    readonly markSameHeadsCommit?: () => void;
    readonly prepare: () => PendingWritePreparation;
    readonly releaseClaim: () => void;
};

export type AutomergeStorageWriteContext = {
    readonly commitOwner: object;
    readonly messageOptions: { readonly message: string | undefined } | undefined;
    readonly scoped: boolean;
    readonly snapshotTransaction: object | undefined;
};

export type AutomergeStorageTransactionLifecycle = 'open' | 'committing' | 'committed' | 'aborted';

export type ActiveAutomergeStorageTransaction = {
    readonly commitOwner: object;
    readonly messageOptions: { readonly message: string | undefined } | undefined;
    readonly snapshotTransaction: object | undefined;
    lifecycle: AutomergeStorageTransactionLifecycle;
    readonly publicationMetadata: Map<string, unknown[]>;
};

export type AutomergeStorageMutationProvenance = {
    readonly owner: object | undefined;
};

export type AutomergeStoragePreparationScope = {
    readonly transaction: ActiveAutomergeStorageTransaction;
    readonly message: string | undefined;
};

export type AutomergeStorageDocumentValidator = (doc: AutomergeStorageReadableDoc) => string | null;

/**
 * Re-enters an open transaction for the synchronous duration of `callback`.
 *
 * Audit CC-10 — the ambient transaction is installed only while the
 * transaction callback runs synchronously, so an async handler loses it at its
 * first `await` and every later write commits unscoped. Browsers have no async
 * context propagation, and widening the ambient across awaits would also
 * capture writes made by unrelated code running in that window (dozens of UI
 * call sites dispatch actions without awaiting them), so the re-entry is
 * explicit rather than implicit.
 */
export type AutomergeStorageTransactionScope = <Result>(callback: () => Result) => Result;

export type AutomergeStorageTransactionControl = {
    readonly scope: AutomergeStorageTransactionScope;
    abort(): void;
    commit(): void;
    /** Whether this open transaction has staged project truth. */
    hasProjectWrites(): boolean;
    validateCommit(validator: () => string | null): void;
    validateDocument(
        docId: AutomergeStorageDocId,
        validator: AutomergeStorageDocumentValidator,
        beforeMutation?: AutomergeStorageDocumentValidator
    ): void;
};

export type AutomergeStorageTransactionOutcome<Result> =
    | { readonly status: 'returned'; readonly value: Result }
    | {
          readonly status: 'threw';
          readonly error: unknown;
      };

export type AutomergeStorageTransactionResult<Result> = AutomergeStorageTransactionControl &
    AutomergeStorageTransactionOutcome<Result>;

export type AutomergeStorageCommitOutcome =
    | { readonly status: 'committed' }
    | { readonly status: 'rolled-back'; readonly error: unknown }
    | { readonly status: 'ambiguous'; readonly error: unknown };

/**
 * Process-wide mutable runtime state, created once by the runtime module or
 * by the commit stage's caller. It is the single holder of the port, the
 * pending-write registry, open commit owners, the active transaction, mutation
 * provenance, projection resets and captured preparation scopes.
 */
export type AutomergeStorageRuntimeState = {
    port: AutomergeStoragePort | null;
    pendingWrites: Set<PendingAutomergeStorageWrite>;
    openCommitOwners: Set<object>;
    activeTransaction: ActiveAutomergeStorageTransaction | undefined;
    mutationProvenance: AutomergeStorageMutationProvenance | undefined;
    projections: Set<{ docId: AutomergeStorageDocId; resetProjection: () => void }>;
    preparationScopes: WeakMap<object, AutomergeStoragePreparationScope>;
};
