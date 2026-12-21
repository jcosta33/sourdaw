import { change, clone, getConflicts, type Doc } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';

import {
    applyCanonicalStorageSlotMutation,
    type CanonicalStorageSlotMutation,
} from './applyCanonicalStorageSlotMutation';
import {
    AutomergeStorageFlushError,
    AutomergeStorageSnapshotTransactionBlockedError,
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
    AutomergeStorageWriteConflictError,
} from './automergeStorageErrors';
import {
    createAutomergeStorageWriteMetadataJournal,
    type AutomergeStorageWriteMetadataHooks,
} from './automergeStorageWriteMetadata';
import { projectPendingFlush } from './projectPendingFlush';
import { rebaseDurableFields } from './rebaseDurableFields';
import { reconcileCrdtSlot, type CrdtEntityIdentityByField, type CrdtSlotPresence } from './reconcileCrdtSlot';
import { runMetadataMutation, type MetadataMutation } from './runMetadataMutation';
import { type AutomergeStorageRebasePendingInput, type StorageAdapter, type StorageHydrateOptions } from './types';

type AutomergeStorageDocId = string;
export const AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY = '_storagePublicationEvidence';

type AutomergeStorageReadableDoc = {
    readonly [key: string]: unknown;
};

type AutomergeStorageMutableDoc = {
    [key: string]: unknown;
};

type AutomergeStoragePreviewContext = {
    readonly documents: Map<AutomergeStorageDocId, Doc<AutomergeStorageMutableDoc>>;
    readonly values: Map<object, unknown>;
    readonly metadata: Map<object, unknown>;
    released: boolean;
};

export type AutomergeStoragePreview = {
    getDocument(docId: string): Readonly<Record<string, unknown>> | undefined;
    release(): void;
    scope<Result>(callback: () => Result): Result;
};

type AutomergeStorageMutationInput = {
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
type AutomergeStoragePortMutationInput = {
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

type PreparedStorageCandidate = {
    readonly token: object;
    isCurrent(): boolean;
    discard(): void;
};
type PreparedStorageClone = {
    requestMaterialization?(signal: AbortSignal): Promise<void>;
    isCurrent(): boolean;
    materialize(): PreparedStorageCandidate;
    discard(): void;
};
type PreparedStorageReuse = {
    readonly candidate: PreparedStorageCandidate;
    readonly owner: object;
    readonly port: AutomergeStoragePort;
    matches(): boolean;
};
type PreparedStorageSet = {
    readonly requestMaterialization?: (signal: AbortSignal) => Promise<void>;
    isCurrent(): boolean;
    clone(): void;
    materialize(): void;
    stage(): boolean;
    discard(): void;
};

type AutomergeStoragePort = {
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

/**
 * Decoder state an adapter keeps in its own closure between `fromCrdt`,
 * `resolveCrdtConflicts` and `mutateCrdt` calls — a decode mirror, a collapsed
 * conflict, a rejected-authority marker. A command-preview scope runs those
 * hooks against the preview's document, so state they write would otherwise
 * replace what the live document's next decode or write reads.
 *
 * `capture` returns the current state and `restore` reinstates a captured one;
 * both must treat the state as an immutable snapshot (replace, never mutate in
 * place), and must not throw.
 */
export type AutomergeStorageDecoderState<State> = {
    capture(): State;
    restore(state: State): void;
};

type AutomergeStorageOptions<TData, TWriteMetadata = never> = {
    /**
     * REQUIRED for any adapter whose `fromCrdt`, `hydrateMissing`,
     * `resolveCrdtConflicts`, `resolveConflicts` or `mutateCrdt` reads or
     * writes closure state that outlives one call. The preview scope swaps
     * this state in for the preview and back out afterwards, so a read inside
     * the scope never changes what the live document decodes or writes.
     */
    decoderState?: AutomergeStorageDecoderState<unknown>;
    /** Optional function to strip ephemeral fields before writing to CRDT. */
    toCrdt?: (value: TData) => Partial<TData>;
    /** Optional function to normalize incoming data on hydrate (e.g. fill missing fields from older schemas). */
    fromCrdt?: (value: TData) => TData;
    /** Replacement projection value when the active document has no slot for this store. */
    hydrateMissing?: () => TData;
    /** Deterministically reconcile concurrent whole-slot values exposed by Automerge. */
    resolveConflicts?: (values: readonly TData[]) => TData;
    /** Reconcile raw concurrent CRDT values before domain decoding when tombstones or schema metadata matter. */
    resolveCrdtConflicts?: (values: readonly unknown[]) => TData;
    /**
     * Mutate a CRDT slot in place so domain entities retain causal identity.
     * Overrides the default in-place reconciliation entirely; a store supplies
     * one only when its slot carries a schema the generic reconciler cannot
     * read, such as an explicit tombstone encoding.
     */
    mutateCrdt?: (input: {
        doc: AutomergeStorageMutableDoc;
        key: string;
        /** The value this write was derived from, already narrowed by `toCrdt`. */
        baseValue: Partial<TData> | null;
        value: TData;
    }) => void;
    /**
     * Validate raw draft authority before this slot is changed or decoded.
     * Runs for sets and clears, including writes with null metadata, before
     * either custom mutation hook or the ordinary identity-aware reconciler.
     * May only inspect the document and throw to refuse the atomic write;
     * value transformation belongs in a mutation hook.
     */
    validateBeforeMutation?: (input: {
        readonly doc: AutomergeStorageReadableDoc;
        readonly key: string;
        readonly metadata: TWriteMetadata | null;
    }) => void;
    /**
     * Explicit metadata-aware mutation path. Unlike the legacy `mutateCrdt`
     * hook, this receives whole-slot clears. The function form receives fresh
     * decoded authority; the object form opts out of that decode.
     */
    mutateCrdtWithMetadata?: MetadataMutation<TData, TWriteMetadata>;
    /**
     * Whether an exact raw slot value is written in this adapter's own wire
     * encoding rather than the store's shape.
     *
     * `findAutomergeStorageRawProjectionLosses` asks whether the projection
     * still contains everything the raw slot held, which presumes the document
     * carries the store's own shape. An adapter owning its encoding writes a
     * form the store never has — entity maps keyed by id, tombstones, a schema
     * version — and `fromCrdt` decodes back out of it. Containment then fails on
     * every such value, and a permanent false loss holds the project in
     * repair-required. Detecting real loss there needs the inverse encoding,
     * which only the adapter has; until it offers one, such a value opts out.
     *
     * The opt-out is per value, not per adapter: an encoding is adopted when the
     * slot is next written, so a document saved by an older build still carries
     * the store's shape in that slot, where containment is a real question and
     * a real loss is observable.
     */
    ownsCrdtEncoding?: (raw: unknown) => boolean;
    /**
     * The raw slot value with the content this store discards on purpose
     * removed. `findAutomergeStorageRawProjectionLosses` compares the
     * projection against that pre-image rather than the document itself.
     * Defaults to identity.
     *
     * The detector's contract — anything the projection cannot return is loss —
     * has to stay exactly that strict, because an undeclared dropped key is how
     * a real projection defect announces itself. A store nevertheless drops some
     * keys by contract: transient view state an older build persisted by
     * mistake, a field retired from the model. There the projection is right and
     * the document is stale, but the detector cannot tell that from a defect,
     * and a document carrying such a key is held in repair-required forever —
     * which refuses every action and every save, including the save that would
     * have rewritten the document without it.
     *
     * A hook removes only what its sanitizer removes by contract, and only from
     * the raw side: applying it to the projection would hide real loss instead.
     */
    discardsRaw?: (raw: unknown) => unknown;
    /**
     * Identity overrides for collections whose rows carry no `id`, keyed by the
     * field name holding the collection. Without an entry a collection of
     * id-less rows is written as one opaque value.
     */
    crdtEntityIdentity?: CrdtEntityIdentityByField;
    /** Rebase a deferred local value over a newer hydrated value. */
    rebasePending?: (
        input: AutomergeStorageRebasePendingInput<TData, TWriteMetadata, AutomergeStorageReadableDoc>
    ) => TData | null;
    /** Re-evaluate a pending journal when document heads change but this slot does not. */
    rebasePendingOnDocumentChange?: true;
    /** Opt in to immutable owner-local metadata captured at each actual set or clear. */
    writeMetadata?: AutomergeStorageWriteMetadataHooks<TData, TWriteMetadata>;
    /** Restore local fields, or only their explicit changes when previousLocalValue is supplied. */
    projectCommittedLocalState?: (input: {
        authorityValue: TData;
        localValue: TData;
        previousLocalValue?: TData;
    }) => TData;
    /** Re-decode the committed document on abort for view-dependent decodes (e.g. the viewed device's rack). */
    reprojectCommittedOnAbort?: boolean;
    /** Rebuild surviving pending values for a view-dependent adapter from the current view after a release. */
    reprojectPendingView?: () => TData | null;
    /** Classify a same-authority update whose changes belong only to the adapter's local read projection. */
    isLocalRuntimeStateUpdate?: (input: { currentValue: TData; nextValue: TData }) => boolean;
    /** Keep declared local fields when a pending owner settles and the visible authority is recomputed. */
    preserveLocalRuntimeStateOnRecompute?: true;
};

export type AutomergeStoragePreparationOptions = {
    readonly preparationPolicy: 'bounded-native-sequence-v1';
    /** Map-key path relative to the prepared slot, supplied by the local write owner. */
    readonly ownedPath: readonly [string, ...string[]];
};

/**
 * An Automerge-backed adapter can force only its own rAF-deferred, unscoped
 * write to settle. The method is bound to the adapter's private commit owner;
 * callers cannot broaden it to another adapter or an open action transaction.
 */
export type AutomergeStorageAdapter<TData, TWriteMetadata = never> = StorageAdapter<TData> & {
    flushPendingUnscopedWrite(): void;
    /**
     * The write metadata recorded so far by the pending write the current
     * mutation context owns — the open action transaction's, else this
     * adapter's unscoped write — or `null` when that owner has none. The
     * journal is dropped with its pending write, so a reader never sees the
     * metadata of a write that rolled back or already committed.
     */
    readOwnPendingWriteMetadata(): TWriteMetadata | null;
    /**
     * The write metadata of the pending writes the caller may see, with writes that recorded none
     * omitted. A reader inside a scoped transaction owner sees that owner's journal and the unscoped
     * write's: it must never author over another open transaction's uncommitted edit, which may still roll
     * back. A reader outside every owner (a notification during an action's `await`) sees every owner's
     * journal, because it shows what is pending, even when a later write by another owner is the visible
     * one. The journals are ordered by each owner's latest write, so an owner's earlier entries can sort
     * after another owner's newer ones: the order says nothing about when an individual entry was
     * authored across owners. An entry is gone once its write commits or rolls back; `setProjected`
     * replaces the visible value but keeps the write, and so its journal. Inside a preview, only that
     * preview's journal.
     */
    readPendingWriteMetadata(): readonly TWriteMetadata[];
    prepareSet?(
        scope: object | undefined,
        value: TData,
        stageValue?: (value: TData) => void,
        options?: AutomergeStoragePreparationOptions
    ): PreparedStorageSet | undefined;
};

type AutomergeStorageWriteContext = {
    readonly commitOwner: object;
    readonly messageOptions: { readonly message: string | undefined } | undefined;
    readonly scoped: boolean;
    readonly snapshotTransaction: object | undefined;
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
type PendingWritePreparation =
    | { readonly status: 'ready'; readonly mutation: AutomergeStorageMutationInput }
    | { readonly status: 'abandon' }
    | { readonly status: 'defer' };

type PendingAutomergeStorageWrite = {
    readonly abort: () => void;
    readonly commitOwner: object;
    readonly didDefer: () => void;
    readonly docId: AutomergeStorageDocId;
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

type ClaimedAutomergeStorageWrite = Omit<PendingAutomergeStorageWrite, 'claim'> & {
    readonly didCommit: () => void;
    readonly didConflict: () => void;
    readonly isCurrent: () => boolean;
    readonly prepare: () => PendingWritePreparation;
    readonly releaseClaim: () => void;
};

type AutomergeStorageTransactionLifecycle = 'open' | 'committing' | 'committed' | 'aborted';

type ActiveAutomergeStorageTransaction = {
    readonly commitOwner: object;
    readonly messageOptions: { readonly message: string | undefined } | undefined;
    readonly snapshotTransaction: object | undefined;
    lifecycle: AutomergeStorageTransactionLifecycle;
    readonly publicationMetadata: Map<string, unknown[]>;
};

const assertAutomergeStorageTransactionOpen = (transaction: ActiveAutomergeStorageTransaction): void => {
    if (transaction.lifecycle === 'open') {
        return;
    }
    if (transaction.lifecycle === 'committing') {
        throw new Error('Automerge storage transaction is committing');
    }
    throw new Error(`Automerge storage transaction has already settled (${transaction.lifecycle})`);
};

const preparationScopes = new WeakMap<
    object,
    {
        transaction: ActiveAutomergeStorageTransaction;
        message: string | undefined;
    }
>();

function resolveAutomergeStorageMessage(
    options: { readonly message: string | undefined } | undefined
): string | undefined {
    return options === undefined ? getAutomergeStoragePort()?.getSemanticMessage?.() : options.message;
}

/** Capture exact owner and semantic intent before the handler's first await, without staging a write. */
export function captureAutomergeStoragePreparationScope(): object | undefined {
    const transaction = activeAutomergeStorageTransaction;
    if (!transaction) {
        return undefined;
    }
    assertAutomergeStorageTransactionOpen(transaction);
    const token = Object.freeze({});
    preparationScopes.set(token, {
        transaction,
        message: resolveAutomergeStorageMessage(transaction.messageOptions),
    });
    return token;
}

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
type AutomergeStorageTransactionScope = <Result>(callback: () => Result) => Result;

type AutomergeStorageDocumentValidator = (doc: AutomergeStorageReadableDoc) => string | null;

type AutomergeStorageTransactionControl = {
    readonly scope: AutomergeStorageTransactionScope;
    abort(): void;
    commit(): void;
    validateCommit(validator: () => string | null): void;
    validateDocument(
        docId: AutomergeStorageDocId,
        validator: AutomergeStorageDocumentValidator,
        beforeMutation?: AutomergeStorageDocumentValidator
    ): void;
};

type AutomergeStorageTransactionOutcome<Result> =
    | { readonly status: 'returned'; readonly value: Result }
    | {
          readonly status: 'threw';
          readonly error: unknown;
      };

type AutomergeStorageTransactionResult<Result> = AutomergeStorageTransactionControl &
    AutomergeStorageTransactionOutcome<Result>;

export {
    AutomergeStorageSnapshotTransactionBlockedError,
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
    AutomergeStorageWriteConflictError,
};

let automergeStoragePort: AutomergeStoragePort | null = null;
const pendingAutomergeStorageWrites = new Set<PendingAutomergeStorageWrite>();
const openAutomergeStorageCommitOwners = new Set<object>();
let activeAutomergeStorageTransaction: ActiveAutomergeStorageTransaction | undefined;
type AutomergeStorageMutationProvenance = {
    readonly owner: object | undefined;
};
let activeAutomergeStorageMutationProvenance: AutomergeStorageMutationProvenance | undefined;
let activeAutomergeStoragePreview: AutomergeStoragePreviewContext | null = null;
type InboundSanitizerEntry = {
    discardsRaw: (raw: unknown) => unknown;
    ownsCrdtEncoding: (raw: unknown) => boolean;
    sanitize: (value: unknown) => unknown;
};
const inboundSanitizersBySlot = new Map<string, InboundSanitizerEntry>();

/**
 * Exact storage transaction owner of the mutation currently reaching the
 * repository, or `undefined` for an unscoped mutation.
 *
 * A storage flush carries the scope captured when its pending write was
 * created, overriding whichever transaction happens to call the flush. With no
 * pending-write provenance, direct repository mutations fall back to the
 * ambient action transaction. This keeps delayed owned commits owned, foreign
 * buffered writes foreign, and direct in-action document mutations attributed
 * to the same exact owner as the action's adapter writes.
 */
export function getCurrentAutomergeStorageMutationOwner(): object | undefined {
    if (activeAutomergeStorageMutationProvenance) {
        return activeAutomergeStorageMutationProvenance.owner;
    }
    return activeAutomergeStorageTransaction?.commitOwner;
}

/** Capture provenance for synchronous authority checks after an asynchronous preparation. */
export function captureAutomergeStorageMutationAuthority(assertAuthority: () => void): () => void {
    const owner = getCurrentAutomergeStorageMutationOwner();
    return (): void => {
        if (owner && !openAutomergeStorageCommitOwners.has(owner)) {
            throw new Error('Captured Automerge storage owner is no longer open');
        }
        runWithAutomergeStorageMutationOwner(owner, assertAuthority);
    };
}

/** Metadata accompanies this owner's real document effect; it never creates a publication by itself. */
export function appendAutomergeStoragePublicationMetadata(docId: string, value: unknown): void {
    const transaction = activeAutomergeStorageTransaction;
    if (!transaction) {
        throw new Error('Publication metadata requires an entered storage transaction');
    }
    assertAutomergeStorageTransactionOpen(transaction);
    const members = transaction.publicationMetadata.get(docId) ?? [];
    members.push(structuredClone(value));
    transaction.publicationMetadata.set(docId, members);
}

/** Run one synchronous repository listener without inheriting its publisher's owner. */
export function runOutsideAutomergeStoragePublisherScope<Result>(callback: () => Result): Result {
    const previousTransaction = activeAutomergeStorageTransaction;
    const previousProvenance = activeAutomergeStorageMutationProvenance;
    activeAutomergeStorageTransaction = undefined;
    activeAutomergeStorageMutationProvenance = undefined;
    try {
        return callback();
    } finally {
        activeAutomergeStorageTransaction = previousTransaction;
        activeAutomergeStorageMutationProvenance = previousProvenance;
    }
}

export function isAutomergeStorageMutationOwned(): boolean {
    return getCurrentAutomergeStorageMutationOwner() !== undefined;
}

function runWithAutomergeStorageMutationOwner<Result>(owner: object | undefined, callback: () => Result): Result {
    const previousProvenance = activeAutomergeStorageMutationProvenance;
    activeAutomergeStorageMutationProvenance = { owner };
    try {
        return callback();
    } finally {
        activeAutomergeStorageMutationProvenance = previousProvenance;
    }
}

function getInboundSanitizerKey(docId: string, key: string): string {
    return `${docId}\u0000${key}`;
}

/**
 * Whether `projected` still contains everything the raw slot held.
 *
 * Array containment is order-insensitive: inbound sanitizers legitimately
 * normalize row order (the automation sanitizer sorts each lane's points by
 * beat on entry, since `AutomationPoint` carries no id and the CRDT
 * reconciler whole-array-replaces such rows), and order is not content — the
 * detector's contract is content loss, not positional drift. Every raw item
 * must still be contained by a DISTINCT projected item, so a raw duplicate
 * with no second projected counterpart is a loss; extras in `projected` never
 * are.
 */
function projectionPreservesRawValue(raw: unknown, projected: unknown): boolean {
    if (Object.is(raw, projected)) {
        return true;
    }
    if (Array.isArray(raw)) {
        return (
            Array.isArray(projected) &&
            projected.length >= raw.length &&
            projectionContainsDistinctItems(raw, projected)
        );
    }
    if (typeof raw !== 'object' || raw === null || typeof projected !== 'object' || projected === null) {
        return false;
    }
    const projectedRecord = projected as Readonly<Record<string, unknown>>;
    return Object.entries(raw).every(
        ([key, value]) =>
            Object.hasOwn(projectedRecord, key) && projectionPreservesRawValue(value, projectedRecord[key])
    );
}

function isScalar(value: unknown): boolean {
    return typeof value !== 'object' || value === null;
}

/**
 * Deterministic identity for the exact-content pre-pass: a recursively
 * key-sorted serialization, so equal content lands in one bucket regardless
 * of key order. Cost is linear in the value's size.
 */
function canonicalProjectionKey(value: unknown): string {
    if (typeof value !== 'object' || value === null) {
        return JSON.stringify(value) ?? 'undefined';
    }
    if (Array.isArray(value)) {
        return `[${value.map(canonicalProjectionKey).join(',')}]`;
    }
    const record = value as Readonly<Record<string, unknown>>;
    return `{${Object.keys(record)
        .toSorted()
        .map((key) => `${JSON.stringify(key)}:${canonicalProjectionKey(record[key])}`)
        .join(',')}}`;
}

function sameDurableValue(left: unknown, right: unknown): boolean {
    if (isScalar(left) || isScalar(right)) {
        return Object.is(left, right);
    }
    return canonicalProjectionKey(left) === canonicalProjectionKey(right);
}

/**
 * Containment of every raw item in a DISTINCT projected item, decided exactly.
 *
 * The check recurs synchronously on every document-origin projection (sync, load, merge, branch switch), and sanitized
 * output is quarantined rather than written back, so the raw slot never converges to projected order — the cost is paid
 * again on every projection. Two passes shape it:
 *
 * The exact pre-pass claims without probing: projected items are bucketed by canonical key and each raw item consumes
 * one bucketed twin. Serialization is linear in serialized content, so a slot whose rows the sanitizer rebuilds into
 * canonical twins of the raw rows pays a small multiple of one positional walk, however many rows it holds — automation
 * points, trim points, ghost points routinely hold thousands. Only the containment predicate decides the contract, so a
 * claimed twin is one the predicate confirms; serialization alone can collide (NaN and null both serialize as `null`).
 * A confirmed twin is deep-equal content, and containment is transitive, so claiming it never turns a matchable
 * remainder unmatchable.
 *
 * The ambiguous residue — raw items with no twin left — runs a complete matching against the unclaimed projected items.
 * Greedy first-fit is not enough there: a narrow raw item can waste the only projected item wide enough for a later one
 * even though a distinct assignment exists. The matching's cost rides on residue size times pool size times probe cost,
 * and each probe is linear in row size. Dropping or adding a key preserves containment but changes the canonical key,
 * so a row-rebuilding sanitizer sends every deviant row to the residue — and a document whose row shapes drifted across
 * builds can send all of them, degrading the pass toward the product of both array lengths. Canonical sort-and-compare
 * of whole arrays would also be too strict: per-item containment tolerates keys `projected` gained.
 */
function projectionContainsDistinctItems(raw: readonly unknown[], projected: readonly unknown[]): boolean {
    const unclaimedTwinsByKey = new Map<string, unknown[]>();
    for (const item of projected) {
        const key = canonicalProjectionKey(item);
        const twins = unclaimedTwinsByKey.get(key);
        if (twins) {
            twins.push(item);
        } else {
            unclaimedTwinsByKey.set(key, [item]);
        }
    }
    const ambiguousRaw: unknown[] = [];
    for (const item of raw) {
        const twins = unclaimedTwinsByKey.get(canonicalProjectionKey(item));
        // Bucket occupancy, not the popped value, decides whether a twin
        // exists: `undefined` is a representable value and must be claimable.
        if (twins !== undefined && twins.length > 0) {
            const twin = twins.pop();
            if (projectionPreservesRawValue(item, twin)) {
                continue;
            }
            twins.push(twin);
        }
        ambiguousRaw.push(item);
    }
    if (ambiguousRaw.length === 0) {
        return true;
    }
    return projectionMatchesAmbiguousItems(ambiguousRaw, [...unclaimedTwinsByKey.values()].flat());
}

/**
 * Identity sentinel for a projected slot no raw item has claimed. `undefined`
 * cannot serve: it is a representable value in `unknown[]`, and a matched raw
 * row of `undefined` would read the slot as free again.
 */
const unclaimedProjectedSlot = Symbol('unclaimedProjectedSlot');

/**
 * Complete bipartite matching over the containment relation between the
 * ambiguous raw items and the projected items the exact pre-pass left
 * unclaimed, via Kuhn's augmenting paths: every ambiguous raw item is
 * matched to a distinct unclaimed projected item that recursively contains
 * it, or the set is reported unmatchable.
 */
function projectionMatchesAmbiguousItems(
    ambiguousRaw: readonly unknown[],
    unclaimedProjected: readonly unknown[]
): boolean {
    const matchedRawByProjected: unknown[] = Array.from(
        { length: unclaimedProjected.length },
        () => unclaimedProjectedSlot
    );
    const tryMatch = (item: unknown, visited: Uint8Array): boolean => {
        for (let candidateIndex = 0; candidateIndex < unclaimedProjected.length; candidateIndex += 1) {
            if (visited[candidateIndex] === 1) {
                continue;
            }
            if (!projectionPreservesRawValue(item, unclaimedProjected[candidateIndex])) {
                continue;
            }
            // Only a candidate the probe accepted is visited: a rejected
            // candidate is no edge for this item, and marking it would block
            // a free candidate an outer item still has an edge to.
            visited[candidateIndex] = 1;
            const owner = matchedRawByProjected[candidateIndex];
            if (owner === unclaimedProjectedSlot || tryMatch(owner, visited)) {
                matchedRawByProjected[candidateIndex] = item;
                return true;
            }
        }
        return false;
    };
    return ambiguousRaw.every((item) => tryMatch(item, new Uint8Array(unclaimedProjected.length)));
}

/**
 * Slots of `document` whose raw content the owning store's projection cannot
 * return, sorted — the evidence `inspectCurrentAgentProjectRepairState` arms
 * repair-required on.
 *
 * Content a store discards by contract is not loss: the slot's `discardsRaw`
 * hook removes it from the raw side first, and everything else the projection
 * drops still reports.
 */
export function findAutomergeStorageRawProjectionLosses(input: {
    docId: string;
    document: Readonly<Record<string, unknown>>;
}): string[] {
    const losses: string[] = [];
    for (const [slot, rawValue] of Object.entries(input.document)) {
        const entry = inboundSanitizersBySlot.get(getInboundSanitizerKey(input.docId, slot));
        // Containment is only well posed against a raw value in the store's own
        // shape; see `ownsCrdtEncoding`.
        if (!entry || entry.ownsCrdtEncoding(rawValue)) {
            continue;
        }
        try {
            if (!projectionPreservesRawValue(entry.discardsRaw(rawValue), entry.sanitize(rawValue))) {
                losses.push(slot);
            }
        } catch {
            losses.push(slot);
        }
    }
    return losses.toSorted();
}

/** Installs one adapter's preview decoder state for a preview scope and returns its restore function. */
type DecoderStateSwap = (context: AutomergeStoragePreviewContext) => () => void;

const decoderStateSwaps = new Set<DecoderStateSwap>();

/**
 * A preview keeps its own decoder state per adapter across its scopes: a value
 * the preview decoded in one scope is cached, so a later scope's write must
 * find the state that decode produced. The first scope starts from the live
 * state, which is what every hook read before adapters declared their state.
 */
function createDecoderStateSwap(state: AutomergeStorageDecoderState<unknown>): DecoderStateSwap {
    const previewStates = new WeakMap<AutomergeStoragePreviewContext, { readonly value: unknown }>();
    return (context) => {
        const liveState = state.capture();
        const previewState = previewStates.get(context);
        if (previewState) {
            state.restore(previewState.value);
        }
        return () => {
            previewStates.set(context, { value: state.capture() });
            state.restore(liveState);
        };
    };
}

function clonePreviewValue<Value>(value: Value): Value {
    return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as Value);
}

export function createAutomergeStoragePreview(
    sourceDocuments: ReadonlyMap<string, Doc<AutomergeStorageMutableDoc>>
): AutomergeStoragePreview {
    const context: AutomergeStoragePreviewContext = {
        documents: new Map([...sourceDocuments].map(([docId, document]) => [docId, clone(document)])),
        values: new Map(),
        metadata: new Map(),
        released: false,
    };

    return {
        getDocument(docId): Readonly<Record<string, unknown>> | undefined {
            if (context.released) {
                return undefined;
            }
            const document = context.documents.get(docId);
            return document ? clonePreviewValue(document) : undefined;
        },
        release(): void {
            context.released = true;
            context.documents.clear();
            context.values.clear();
            context.metadata.clear();
        },
        scope<Result>(callback: () => Result): Result {
            if (context.released) {
                throw new Error('Automerge storage preview has been released');
            }
            if (activeAutomergeStoragePreview && activeAutomergeStoragePreview !== context) {
                throw new Error('Another Automerge storage preview is already active');
            }
            const previous = activeAutomergeStoragePreview;
            activeAutomergeStoragePreview = context;
            const swapOuts: (() => void)[] = [];
            try {
                // Only the outermost entry swaps: a nested scope of the same
                // preview already runs on the preview's adapter state.
                if (previous === null) {
                    for (const swapIn of decoderStateSwaps) {
                        swapOuts.push(swapIn(context));
                    }
                }
                return callback();
            } finally {
                for (const swapOut of swapOuts.toReversed()) {
                    swapOut();
                }
                activeAutomergeStoragePreview = previous;
            }
        },
    };
}

function isCanonicalJsonValue(value: unknown): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return true;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value);
    }
    if (Array.isArray(value)) {
        return Array.from(value).every(isCanonicalJsonValue);
    }
    if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) {
        return false;
    }
    return Reflect.ownKeys(value).every((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return (
            typeof key === 'string' &&
            descriptor?.enumerable === true &&
            Object.hasOwn(descriptor, 'value') &&
            isCanonicalJsonValue(descriptor.value)
        );
    });
}

/**
 * How a coalesced document write ended, and what its failure says about the
 * document.
 *
 * Legacy ports use the moment the coalesced `changeFn` returns, as the
 * durability contract on `AutomergeStoragePort.mutateDoc` requires. Validated
 * ports instead acknowledge the actual installation of the accepted candidate:
 * its mutation callback may have returned before a validator rejects it.
 *
 * - `rolled-back` — the mutation never reached the document. Either the port
 *   threw before it ran `changeFn` at all, or `changeFn` threw and the change
 *   transaction was rolled back. A slot validator that refuses an unsupported
 *   schema lands here, and its own error is what the caller must see.
 * - `ambiguous` — `changeFn` completed and something after it threw. The change
 *   is published; the write is durable even though the flush failed.
 */
type AutomergeStorageCommitOutcome =
    | { readonly status: 'committed' }
    | { readonly status: 'rolled-back'; readonly error: unknown }
    | { readonly status: 'ambiguous'; readonly error: unknown };

function createAutomergeStorageChangeFn(
    mutations: readonly AutomergeStorageMutationInput[],
    validatesMaterialized: boolean,
    finishApplication: () => void,
    validateDocument?: AutomergeStorageDocumentValidator,
    publicationMetadata?: readonly unknown[]
): (doc: AutomergeStorageMutableDoc) => void {
    const changedKeys = [...new Set(mutations.map((mutation) => mutation.key))];
    return (doc) => {
        const observesMetadata =
            publicationMetadata !== undefined || Object.hasOwn(doc, AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY);
        const before = observesMetadata
            ? mutations.map(({ key }) => JSON.stringify({ present: Object.hasOwn(doc, key), value: doc[key] }))
            : [];
        for (const mutation of mutations) {
            if (mutation.isCurrent && !mutation.isCurrent()) {
                throw new Error('Automerge storage execution was invalidated before publication');
            }
            mutation.changeFn(doc);
        }
        const validationFailure = validatesMaterialized ? null : (validateDocument?.(doc) ?? null);
        if (validationFailure) {
            throw new AutomergeStorageTransactionValidationError(validationFailure);
        }
        if (
            observesMetadata &&
            mutations.some(
                ({ key }, index) =>
                    before[index] !== JSON.stringify({ present: Object.hasOwn(doc, key), value: doc[key] })
            )
        ) {
            if (changedKeys.includes(AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY)) {
                throw new Error('Publication metadata overlaps an action-owned document slot');
            }
            if (publicationMetadata) {
                doc[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY] = structuredClone(publicationMetadata);
            } else {
                delete doc[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY];
            }
        }
        if (!validatesMaterialized) {
            finishApplication();
        }
    };
}

/** One Automerge change is the atomic commit boundary for keys sharing a document and owner. */
function commitAutomergeStorageMutations(
    mutations: readonly AutomergeStorageMutationInput[],
    owner: object | undefined,
    validateDocument?: AutomergeStorageDocumentValidator,
    publicationMetadata?: readonly unknown[],
    beforeMutation?: AutomergeStorageDocumentValidator
): AutomergeStorageCommitOutcome {
    const firstMutation = mutations[0];
    if (!firstMutation) {
        return { status: 'committed' };
    }

    const port = getAutomergeStoragePort();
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
    const validatesMaterialized = mutateDocValidated !== undefined;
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
    return runWithAutomergeStorageMutationOwner(owner, () => {
        try {
            const input: AutomergeStoragePortMutationInput = {
                docId: firstMutation.docId,
                beforeChange: beforeMutation
                    ? (document) => {
                          const reason = beforeMutation(document);
                          if (reason) {
                              throw new AutomergeStorageTransactionValidationError(reason);
                          }
                      }
                    : undefined,
                changedKeys,
                changeFn: createAutomergeStorageChangeFn(
                    mutations,
                    validatesMaterialized,
                    () => {
                        finishApplication();
                        application.appliedChangeFn = true;
                    },
                    validateDocument,
                    publicationMetadata
                ),
                message,
                snapshotTransaction: firstMutation.snapshotTransaction,
            };
            if (validateDocument && mutateDocValidated) {
                const preparedMutations = mutations.filter((mutation) => mutation.prepared);
                const prepared = preparedMutations.length === 1 ? preparedMutations[0]?.prepared : undefined;
                if (preparedMutations.length > 1) {
                    // Reuse admits exactly one prepared primary change; several is a race, not a bundle.
                    for (const mutation of preparedMutations) {
                        mutation.prepared?.candidate.discard();
                    }
                }
                let preparedCandidate: object | undefined;
                let preparedCandidateChangeFn: ((doc: AutomergeStorageMutableDoc) => void) | undefined;
                if (prepared) {
                    // A changed authority is a real refusal, never a reason to conceal the race with recomputation.
                    if (prepared.port !== port || !prepared.candidate.isCurrent()) {
                        throw new Error('Prepared Automerge mutation authority changed before publication');
                    }
                    if (prepared.owner === owner && publicationMetadata === undefined && prepared.matches()) {
                        preparedCandidate = prepared.candidate.token;
                        if (mutations.length > 1) {
                            const preparedMutation = preparedMutations[0];
                            const supplementalMutations = mutations.filter((mutation) => mutation !== preparedMutation);
                            preparedCandidateChangeFn = createAutomergeStorageChangeFn(
                                supplementalMutations,
                                true,
                                () => undefined,
                                validateDocument
                            );
                        }
                    } else {
                        prepared.candidate.discard();
                    }
                }
                const validatedInput: Parameters<typeof mutateDocValidated>[0] = {
                    ...input,
                    validateDocument: (document) => {
                        const failure = validateDocument(document);
                        if (failure) {
                            throw new AutomergeStorageTransactionValidationError(failure);
                        }
                    },
                    beforePublication: finishApplication,
                    onPublished: () => {
                        application.appliedChangeFn = true;
                        if (preparedCandidate !== undefined) {
                            const installed = performance.now();
                            performance.measure('automerge-storage-prepared-publication', {
                                start: installed,
                                end: installed,
                            });
                            performance.clearMeasures('automerge-storage-prepared-publication');
                        }
                    },
                };
                if (preparedCandidate !== undefined) {
                    validatedInput.preparedCandidate = preparedCandidate;
                    if (preparedCandidateChangeFn) {
                        validatedInput.preparedCandidateChangeFn = preparedCandidateChangeFn;
                    }
                }
                mutateDocValidated.call(port, validatedInput);
                if (!application.appliedChangeFn) {
                    throw new Error('Validated Automerge mutation did not acknowledge publication');
                }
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

/**
 * Captures the transaction that is active right now, returning a function that
 * re-enters it later.
 *
 * Audit CC-10 — an `async` action handler runs inside the action's transaction
 * only until its first `await`; after that the ambient scope is gone and every
 * store write it makes commits on its own, outside the action's atomic commit,
 * and survives an abort that should have discarded it.
 *
 * A handler that writes after an `await` calls this **synchronously, before
 * that await**, and wraps the later writes in the returned function:
 *
 * ```ts
 * execute: async (action) => {
 *     const scope = captureAutomergeStorageTransactionScope();
 *     const rendered = await render(action);
 *     scope(() => { trackStore.set(rendered); });
 * }
 * ```
 *
 * Capture is explicit rather than implicit because browsers have no async
 * context propagation: keeping the ambient transaction installed across an
 * `await` would also capture writes made by unrelated code running in that
 * window, and this app dispatches many actions without awaiting them.
 *
 * With no transaction active the returned function simply runs the callback,
 * which is the correct unscoped behaviour for a handler invoked outside
 * `executeAppAction`.
 *
 * The returned function takes a **synchronous** callback. It restores the
 * previous ambient transaction in a `finally` that runs as soon as the
 * callback's synchronous portion returns, so `scope(async () => …)` un-scopes
 * at that callback's own first `await` and silently reproduces the bug this
 * exists to fix. Await outside, write inside; two writes separated by an
 * `await` need two calls. Capturing after an `await` degrades the same silent
 * way, since there is no longer a transaction to capture.
 */
export function captureAutomergeStorageTransactionScope(): AutomergeStorageTransactionScope {
    const capturedTransaction = activeAutomergeStorageTransaction;
    if (!capturedTransaction) {
        return (callback) => callback();
    }

    return (callback) => {
        assertAutomergeStorageTransactionOpen(capturedTransaction);
        const previous = activeAutomergeStorageTransaction;
        activeAutomergeStorageTransaction = capturedTransaction;
        try {
            return callback();
        } finally {
            activeAutomergeStorageTransaction = previous;
        }
    };
}

/**
 * Scope one action write path to an opaque snapshot transaction.
 *
 * `callback` receives a `scope` that re-enters this transaction, equivalent to
 * `captureAutomergeStorageTransactionScope()` called inside it.
 */
export function runWithAutomergeStorageTransaction<Result>(
    snapshotTransaction: object | undefined,
    callback: (scope: AutomergeStorageTransactionScope) => Result,
    options?: { readonly message: string | undefined }
): AutomergeStorageTransactionResult<Result> {
    const previousTransaction = activeAutomergeStorageTransaction;
    const transaction: ActiveAutomergeStorageTransaction = {
        commitOwner: Object.freeze({}),
        messageOptions: options === undefined ? undefined : Object.freeze({ message: options.message }),
        lifecycle: 'open',
        snapshotTransaction,
        publicationMetadata: new Map(),
    };
    activeAutomergeStorageTransaction = transaction;
    openAutomergeStorageCommitOwners.add(transaction.commitOwner);
    const commitValidators: Array<() => string | null> = [];
    const documentValidators = new Map<AutomergeStorageDocId, AutomergeStorageDocumentValidator>();
    const beforeMutationValidators = new Map<AutomergeStorageDocId, AutomergeStorageDocumentValidator>();
    let outcome: AutomergeStorageTransactionOutcome<Result>;

    const scope: AutomergeStorageTransactionScope = (scopedCallback) => {
        assertAutomergeStorageTransactionOpen(transaction);
        const previous = activeAutomergeStorageTransaction;
        activeAutomergeStorageTransaction = transaction;
        try {
            return scopedCallback();
        } finally {
            activeAutomergeStorageTransaction = previous;
        }
    };

    try {
        outcome = { status: 'returned', value: callback(scope) };
    } catch (error) {
        outcome = { status: 'threw', error };
    } finally {
        activeAutomergeStorageTransaction = previousTransaction;
    }

    const control: AutomergeStorageTransactionControl = {
        scope,
        abort(): void {
            if (transaction.lifecycle === 'committed' || transaction.lifecycle === 'aborted') {
                return;
            }
            assertAutomergeStorageTransactionOpen(transaction);
            transaction.lifecycle = 'aborted';
            openAutomergeStorageCommitOwners.delete(transaction.commitOwner);
            for (const pending of [...pendingAutomergeStorageWrites]) {
                if (
                    pending.commitOwner === transaction.commitOwner &&
                    pending.snapshotTransaction === transaction.snapshotTransaction
                ) {
                    pending.abort();
                }
            }
        },
        commit(): void {
            if (transaction.lifecycle === 'committed' || transaction.lifecycle === 'aborted') {
                return;
            }
            assertAutomergeStorageTransactionOpen(transaction);
            transaction.lifecycle = 'committing';
            try {
                for (const validateCommit of commitValidators) {
                    const validationFailure = validateCommit();
                    if (validationFailure) {
                        throw new AutomergeStorageTransactionValidationError(validationFailure);
                    }
                }
                openAutomergeStorageCommitOwners.delete(transaction.commitOwner);
                flushMatchingAutomergeStorageWrites(
                    (pending) =>
                        pending.commitOwner === transaction.commitOwner &&
                        pending.snapshotTransaction === transaction.snapshotTransaction,
                    documentValidators,
                    undefined,
                    transaction.publicationMetadata,
                    beforeMutationValidators
                );
            } catch (error) {
                if (error instanceof AutomergeStorageFlushError && error.committedDocumentCount > 0) {
                    transaction.lifecycle = 'committed';
                    for (const pending of [...pendingAutomergeStorageWrites]) {
                        if (
                            pending.commitOwner === transaction.commitOwner &&
                            pending.snapshotTransaction === transaction.snapshotTransaction
                        ) {
                            pending.abort();
                        }
                    }
                    throw new AutomergeStorageTransactionCommittedError(error.failure);
                }

                transaction.lifecycle = 'open';
                openAutomergeStorageCommitOwners.add(transaction.commitOwner);
                throw error instanceof AutomergeStorageFlushError ? error.failure : error;
            }
            transaction.lifecycle = 'committed';
        },
        validateCommit(validator): void {
            assertAutomergeStorageTransactionOpen(transaction);
            commitValidators.push(validator);
        },
        validateDocument(docId, validator, beforeMutation): void {
            assertAutomergeStorageTransactionOpen(transaction);
            if (documentValidators.has(docId)) {
                throw new Error(`Automerge storage transaction already has a validator for document: ${docId}`);
            }
            documentValidators.set(docId, validator);
            if (beforeMutation) {
                beforeMutationValidators.set(docId, beforeMutation);
            }
        },
    };

    return { ...outcome, ...control };
}

function flushMatchingAutomergeStorageWrites(
    matches: (pending: PendingAutomergeStorageWrite) => boolean,
    documentValidators: ReadonlyMap<AutomergeStorageDocId, AutomergeStorageDocumentValidator> = new Map(),
    /**
     * Attribution for an unscoped write a scoped transaction settles
     * deliberately. The settlement is that transaction's own write
     * preparation, so its document mutation counts as the transaction's work;
     * only `settleUnscopedPredecessor` supplies this. Every other flush of an
     * unscoped write — its own rAF, the external `flushPendingUnscopedWrite` —
     * lands unowned, exactly like any foreign buffered write.
     */
    attributeMutationsTo?: object,
    publicationMetadata: ReadonlyMap<string, readonly unknown[]> = new Map(),
    beforeMutationValidators: ReadonlyMap<AutomergeStorageDocId, AutomergeStorageDocumentValidator> = new Map()
): void {
    let firstError: unknown;
    let committedDocumentCount = 0;
    const validatedDocumentIds = new Set<AutomergeStorageDocId>();
    const groups = new Map<string, Map<object, ClaimedAutomergeStorageWrite[]>>();
    const claims: ClaimedAutomergeStorageWrite[] = [];

    const selectedWrites = [...pendingAutomergeStorageWrites].filter(
        (pending) => matches(pending) && !openAutomergeStorageCommitOwners.has(pending.commitOwner)
    );
    const port = getAutomergeStoragePort();
    for (const pending of selectedWrites) {
        if (port?.isMutationBlockedBySnapshotTransaction?.(pending.docId, pending.snapshotTransaction)) {
            throw new AutomergeStorageSnapshotTransactionBlockedError(pending.docId);
        }
    }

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

    try {
        for (const [docId, ownerGroups] of groups) {
            for (const writes of ownerGroups.values()) {
                const firstWrite = writes[0];
                if (!firstWrite) {
                    continue;
                }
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
                        firstError ??= error;
                    }
                }

                if (preparationFailed) {
                    // Audit CC-7 — `prepare()` already cancelled each write's
                    // animation frame, and nothing re-arms it. Leaving the group
                    // pending kept it in the write set forever with a dead frame:
                    // the owner slot stayed occupied, so every later set() reused
                    // it without scheduling a flush and the adapter silently
                    // stopped persisting. Abort instead — the value could not be
                    // serialized, so it can never reach the document, and the
                    // cache must fall back to the last committed value rather
                    // than keep serving a write that will never land. The
                    // collected error still propagates to the caller below.
                    for (const write of writes) {
                        write.abort();
                    }
                    continue;
                }
                if (preparationUnavailable) {
                    // The group is atomic, so one unpreparable write blocks all of
                    // them. Each write still takes the terminal its own
                    // preparation earned: an abandoned value is rolled back
                    // (audit CC-5), while a write merely blocked by a sibling —
                    // or waiting for the CRDT port — keeps its optimistic value.
                    const abandoned = new Set(abandonedWrites);
                    for (const write of writes) {
                        if (abandoned.has(write)) {
                            write.abort();
                            continue;
                        }
                        write.didDefer();
                    }
                    continue;
                }
                if (writes.some((write) => !write.isCurrent())) {
                    for (const write of writes) {
                        write.didDefer();
                    }
                    continue;
                }

                const outcome = commitAutomergeStorageMutations(
                    mutations,
                    firstWrite.scoped ? firstWrite.commitOwner : attributeMutationsTo,
                    documentValidators.get(docId),
                    publicationMetadata.get(docId),
                    beforeMutationValidators.get(docId)
                );
                if (documentValidators.has(docId)) {
                    validatedDocumentIds.add(docId);
                }
                if (outcome.status === 'rolled-back') {
                    // Nothing reached the document, so this group did not commit
                    // and must not make a later document's failure look like a
                    // partial commit. A slot validator that refuses before writing
                    // reaches the caller as its own error rather than as
                    // "transaction committed", which would say the opposite of
                    // what happened.
                    firstError ??= outcome.error;
                    if (outcome.error instanceof AutomergeStorageWriteConflictError) {
                        for (const write of writes) {
                            try {
                                write.didConflict();
                            } catch (error) {
                                firstError ??= error;
                            }
                        }
                        for (const write of writes) {
                            try {
                                write.abort();
                            } catch (error) {
                                firstError ??= error;
                            }
                        }
                    }
                    continue;
                }

                // Both remaining outcomes moved the document.
                committedDocumentCount += 1;
                if (outcome.status === 'ambiguous') {
                    // `changeFn` completed before the failure, so the change is
                    // published and the durable terminal cannot be taken back —
                    // even for the first document.
                    firstError ??= outcome.error;
                }

                for (const write of writes) {
                    try {
                        write.didCommit();
                    } catch (error) {
                        firstError ??= error;
                        write.abort();
                    }
                }
            }
        }

        const port = getAutomergeStoragePort();
        for (const [docId, validateDocument] of documentValidators) {
            if (validatedDocumentIds.has(docId)) {
                continue;
            }
            try {
                const document = port?.getDoc(docId);
                const beforeFailure = beforeMutationValidators.get(docId)?.(document ?? {}) ?? null;
                const validationFailure = beforeFailure ?? validateDocument(document ?? {});
                if (validationFailure) {
                    firstError ??= new AutomergeStorageTransactionValidationError(validationFailure);
                }
            } catch (error) {
                firstError ??= error;
            }
        }

        if (firstError !== undefined) {
            throw new AutomergeStorageFlushError(firstError, committedDocumentCount);
        }
    } finally {
        for (const claim of claims) {
            claim.releaseClaim();
        }
    }
}

function flushAutomergeStorageWriteOwner(write: PendingAutomergeStorageWrite, attributeMutationsTo?: object): void {
    flushMatchingAutomergeStorageWrites(
        (pending) =>
            pending.commitOwner === write.commitOwner && pending.snapshotTransaction === write.snapshotTransaction,
        undefined,
        attributeMutationsTo
    );
}

export function flushAutomergeStorageWrites(snapshotTransaction?: object): void {
    flushMatchingAutomergeStorageWrites(
        (pending) => snapshotTransaction === undefined || pending.snapshotTransaction === snapshotTransaction
    );
}

/** Exists so a test helper can prove a write it made added a pending write, not just that one already exists. */
export function countPendingAutomergeStorageWrites(): number {
    return pendingAutomergeStorageWrites.size;
}

/** Pending writes from another owner can make projected stores newer than the committed document. */
export function hasForeignPendingAutomergeStorageWrites(docId: AutomergeStorageDocId): boolean {
    return hasForeignPendingWritesForOwner(docId, getCurrentAutomergeStorageMutationOwner());
}

/** Pending writes on `docId` belonging to an owner other than the captured transaction `owner`. */
export function hasForeignPendingWritesForOwner(docId: AutomergeStorageDocId, owner?: object): boolean {
    return [...pendingAutomergeStorageWrites].some(
        (pending) => pending.docId === docId && pending.commitOwner !== owner
    );
}

/** Pending writes staged by the active transaction make projected stores newer than the committed document. */
export function hasOwnedPendingAutomergeStorageWrites(docId: AutomergeStorageDocId): boolean {
    const owner = getCurrentAutomergeStorageMutationOwner();
    return [...pendingAutomergeStorageWrites].some(
        (pending) => pending.docId === docId && pending.commitOwner === owner
    );
}

export function configureAutomergeStoragePort(port: AutomergeStoragePort | null): void {
    const previousPort = automergeStoragePort;
    if (previousPort === port) {
        return;
    }
    automergeStoragePort = port;
    if (previousPort === null) {
        // Writes buffered before any port existed never belonged to an
        // outgoing backend; they keep the deferred-baseline contract (#4109).
        return;
    }
    for (const pending of [...pendingAutomergeStorageWrites]) {
        pending.notePortChange?.();
    }
}

/**
 * Every live adapter, so an authority switch can drop the outgoing project's
 * caches. Without this the stores keep the previous project's values and the
 * first projection against the fresh document resurrects them (audit CC-2).
 */
const automergeStorageProjections = new Set<{
    docId: AutomergeStorageDocId;
    resetProjection: () => void;
}>();

/**
 * Drop the projected caches of every store backed by `docId` and restore each
 * one to its `hydrateMissing` default. Call this when the document authority is
 * replaced, before anything projects from the new document.
 */
export function resetAutomergeStorageProjections(docId: AutomergeStorageDocId): void {
    for (const projection of [...automergeStorageProjections]) {
        if (projection.docId === docId) {
            // Guarded per projection: a throw partway through used to leave an
            // arbitrary subset of stores still holding the outgoing project
            // while the rest had been reset — the stale-bleed this function
            // exists to prevent, applied to whichever projections happened to
            // come after the failing one. Callers also treat "this returned" as
            // "every projection is reset", so it must not exit early.
            try {
                projection.resetProjection();
            } catch (error) {
                logger.error(new Error('Automerge projection reset failed', { cause: error }));
            }
        }
    }
}

const getAutomergeStoragePort = (): AutomergeStoragePort | null => {
    return automergeStoragePort;
};

export function waitForAutomergeSnapshotTransaction(snapshotTransaction?: object): Promise<void> {
    return getAutomergeStoragePort()?.waitForSnapshotTransaction?.(snapshotTransaction) ?? Promise.resolve();
}

/**
 * A storage adapter that persists store state in an Automerge CRDT document.
 *
 * Each store gets a dedicated key within an Automerge document. Writes go through the automergeRepository, which
 * handles change tracking and sync. Reads come from a fast in-memory cache.
 *
 * Use `toCrdt` to strip ephemeral fields that shouldn't be persisted or synced (e.g. `isPlaying`, `playheadPosition` on
 * the transport store).
 *
 * ## CRDT write batching
 *
 * `set()` updates the in-memory cache immediately (so the UI stays responsive). The actual Automerge `changeDoc()`
 * write is deferred to the next animation frame via `requestAnimationFrame`. This collapses rapid burst updates (knob
 * sweeps, fader drags, clip moves) into a single CRDT mutation per frame.
 *
 * ## Automerge v3 constraints handled here
 *
 * Values read from an Automerge doc are Proxy objects. Automerge rejects re-inserting a proxy into a `change()` call.
 * It also rejects `undefined` values. `toDocSafe()` strips both via a JSON round-trip.
 */
export const createAutomergeStorage = <TData, TWriteMetadata = never>(
    docId: AutomergeStorageDocId,
    key: string,
    options?: AutomergeStorageOptions<TData, TWriteMetadata>
): AutomergeStorageAdapter<TData, TWriteMetadata> => {
    const toCrdt = options?.toCrdt;
    const fromCrdt = options?.fromCrdt;
    const hydrateMissing = options?.hydrateMissing;
    const resolveConflicts = options?.resolveConflicts;
    const resolveCrdtConflicts = options?.resolveCrdtConflicts;
    const mutateCrdt = options?.mutateCrdt;
    const ownsCrdtEncoding = options?.ownsCrdtEncoding;
    const discardsRaw = options?.discardsRaw;
    const crdtEntityIdentity = options?.crdtEntityIdentity;
    const rebasePending = options?.rebasePending;
    const rebasePendingOnDocumentChange = options?.rebasePendingOnDocumentChange;
    const writeMetadata = options?.writeMetadata;
    const mutateCrdtWithMetadata = options?.mutateCrdtWithMetadata;
    const validateBeforeMutation = options?.validateBeforeMutation;
    const projectCommittedLocalState = options?.projectCommittedLocalState;
    const isLocalRuntimeStateUpdate = options?.isLocalRuntimeStateUpdate;
    const preserveLocalRuntimeStateOnRecompute = options?.preserveLocalRuntimeStateOnRecompute;
    type AdapterPendingWrite = {
        /**
         * The base-capture snapshot of the document slot — `getDoc`, never the cache. The reconcile's absence law reads
         * it: a node the document lacks that this snapshot also lacked is the writer's own stranded seed and lands; a
         * node the snapshot held is a peer's newer deletion and stands. Refreshed at every re-anchor of `baseValue`
         * below, so the two always describe the same moment.
         */
        baseDocumentPresence: CrdtSlotPresence | undefined;
        baseValue: TData | null;
        /**
         * Whether the base fails to describe the document this write will flush against — a port swap invalidated it,
         * or it was derived from a retained deferred baseline no document ever held. The flush then claims `baseValue:
         * null` — every field is its delta and no absence is decided — while the pending's own `baseValue` stands
         * untouched: it is the provenance the three-way rebase attributes this writer's delta with (#3183), and nulling
         * it would recast document content the pending merely absorbed as this writer's edit (#4962). Cleared wherever
         * the base is re-anchored beside a fresh presence snapshot, the instant it again describes the document it will
         * flush against.
         */
        flushBaseUnknown: boolean;
        metadata: TWriteMetadata | null;
        message: string | undefined;
        rafId: number | null;
        revision: number;
        scoped: boolean;
        snapshotWaitToken: object | null;
        value: TData | null;
        write: PendingAutomergeStorageWrite;
        claimedExecution: ClaimedAutomergeStorageWrite | null;
        prepared?: { candidate: PreparedStorageCandidate; matches(): boolean; port: AutomergeStoragePort };
    };
    let cachedValue: TData | null = null;
    let committedCacheValue: TData | null = null;
    /**
     * Whether `committedCacheValue` is a retained deferred baseline (#4109) —
     * a value no document ever received — rather than committed or hydrated
     * authority. Cleared wherever genuine authority replaces the baseline.
     */
    let committedCacheIsDeferred = false;
    let committedCacheRevision = 0;
    let absencePresentation: 'null' | 'default' = 'null';
    let projectionGeneration = 0;
    let acceptedAuthorityEpoch = 0;
    let inboundProjector:
        ((input: { value: TData | null; purpose: 'baseline' | 'visible' }) => TData | null) | undefined;
    const previewIdentity = Object.freeze({});

    const getPreviewValue = (context: AutomergeStoragePreviewContext): TData | null => {
        if (!context.values.has(previewIdentity)) {
            // Some domain decoders intentionally preserve ephemeral local fields by
            // reading their owning store. Seed that recursive read with the live
            // projection while the declared-head CRDT value is being decoded.
            context.values.set(previewIdentity, cachedValue);
            const document = context.documents.get(docId);
            const rawValue = document?.[key];
            let initialValue: TData | null = null;
            if (rawValue !== undefined) {
                let rawValues: readonly unknown[] = [rawValue];
                if (document && (resolveConflicts || resolveCrdtConflicts)) {
                    const conflicts = getConflicts(document, key);
                    if (conflicts) {
                        rawValues = Object.entries(conflicts)
                            .sort(([leftActor], [rightActor]) => leftActor.localeCompare(rightActor))
                            .map(([, conflictValue]) => conflictValue);
                    }
                }
                const clonedValues = clonePreviewValue(rawValues);
                const normalizedValues = fromCrdt
                    ? clonedValues.map((value) => fromCrdt(value as TData))
                    : (clonedValues as TData[]);
                const firstValue = normalizedValues[0];
                if (firstValue !== undefined) {
                    initialValue = firstValue;
                    if (resolveCrdtConflicts && clonedValues.length > 1) {
                        initialValue = resolveCrdtConflicts(clonedValues);
                    } else if (resolveConflicts && normalizedValues.length > 1) {
                        initialValue = resolveConflicts(normalizedValues);
                    }
                }
            } else if (hydrateMissing) {
                initialValue = clonePreviewValue(hydrateMissing());
            }
            context.values.set(previewIdentity, initialValue);
        }
        return context.values.get(previewIdentity) as TData | null;
    };

    const foldPreviewWriteMetadata = (
        context: AutomergeStoragePreviewContext,
        captured: TWriteMetadata | null
    ): void => {
        if (captured === null || !writeMetadata) {
            return;
        }
        const current = (context.metadata.get(previewIdentity) ?? null) as TWriteMetadata | null;
        context.metadata.set(previewIdentity, metadataJournal.reduce(current, captured));
    };

    const setPreviewValue = (
        context: AutomergeStoragePreviewContext,
        value: TData | null,
        operation: 'set' | 'clear'
    ): void => {
        const document = context.documents.get(docId);
        const previewBase = getPreviewValue(context);
        const capturedMetadata = metadataJournal.capture(previewBase, value, operation);
        const mutation = createMutation(value, previewBase, undefined, undefined, undefined, capturedMetadata);
        if (!document || !mutation) {
            throw new Error(`Automerge storage preview document is unavailable: ${docId}`);
        }
        context.documents.set(
            docId,
            change(document, (draft) => {
                mutation.changeFn(draft);
            })
        );
        context.values.set(previewIdentity, clonePreviewValue(value));
        foldPreviewWriteMetadata(context, capturedMetadata);
    };

    // Slot absence is still authoritative once hydrate has observed a document.
    // Keep that fact separate from revision counters, which only advance for a
    // present slot, a local commit, or an explicit projection reset.
    let hasObservedDocumentAuthority = false;
    /**
     * Set-time high-water mark of the newest committed value. Unlike
     * committedCacheRevision (bumped at COMMIT time), this records the
     * revision the committed pending carried at its last set() — so an
     * unscoped write made after the committed set but before the commit is
     * correctly seen as newer (review #601). Hydrate bumps it like the
     * committed revision since hydrated values are causally newest.
     */
    let committedSetRevision = 0;
    let cachedRevision = 0;
    let nextRevision = 0;
    const pendingWritesByOwner = new Map<object, AdapterPendingWrite>();
    let unscopedCommitOwner: object | undefined;
    /**
     * §119.2 — Cached canonical JSON of the last hydrate. Lets hydrate()
     * skip re-stringifying cachedValue on every sync message when the
     * incoming doc slot hasn't changed (hot path during multi-peer
     * collaboration).
     */
    let lastHydratedJson: string | null = null;
    /**
     * Audit CC-1 — document version identity at the last completed hydrate of a
     * *present* slot. Heads that have not moved mean the slot's bytes cannot
     * have changed, so the `lastHydratedJson` compare above would early-return
     * anyway; the check lets us reach that answer without stringifying the
     * slot. Only the present branch records it (the absent branch clears
     * `lastHydratedJson`), so the fast path stays exactly equivalent to the
     * JSON compare it replaces.
     */
    let lastHydratedHeads: string | null = null;
    // The read-only document that supplied the committed baseline. A settled
    // predecessor must not pair that baseline with a later global document read.
    let committedAuthorityDocument: AutomergeStorageReadableDoc | undefined;
    /**
     * Both compares above answer "is the document what the store last
     * projected?", which holds only while the committed value is still that
     * projection. A local commit or a settled conflict replaces it with a
     * fresher read of the document, and a deferred write replaces it with a
     * value the document never held, so each forgets the last hydrate: the
     * document handed back later (a branch switched back to) can match the
     * remembered one while the store holds something else.
     */
    const forgetLastHydratedDocument = (): void => {
        lastHydratedJson = null;
        lastHydratedHeads = null;
    };
    /**
     * Listeners for visible-value changes that happen outside a synchronous
     * get/set/clear/hydrate call — a deferred rAF commit or abort landing
     * after an interleaved hydrate changed what get() returns, so the owning
     * store must re-notify its subscribers (the template-load e2e regression:
     * UI wedged on the hydrated value while get() already held the commit).
     */
    const deferredChangeListeners = new Set<() => void>();

    const notifyDeferredChange = (): void => {
        for (const listener of [...deferredChangeListeners]) {
            try {
                listener();
            } catch (error) {
                logger.warn('[AutomergeStorage] deferred-change listener failed:', error);
            }
        }
    };

    const toDocSafe = <TValue>(value: TValue): TValue => JSON.parse(JSON.stringify(value)) as TValue;
    const metadataJournal = createAutomergeStorageWriteMetadataJournal<TData, TWriteMetadata>(writeMetadata, toDocSafe);

    /**
     * What the document itself holds in this slot right now, detached from the
     * live Automerge proxies — or `undefined` when there is no document to
     * read, which leaves every absence undecided. Captured in the same
     * instant as a pending's `baseValue`: a later read would describe a
     * document the base never saw, and the reconcile's absence law needs the
     * two to agree.
     */
    const captureBaseDocumentPresence = (): CrdtSlotPresence | undefined => {
        const document = getAutomergeStoragePort()?.getDoc(docId);
        if (!document) {
            return undefined;
        }
        const rawValue = document[key];
        return { slot: rawValue === undefined ? undefined : toDocSafe(rawValue) };
    };

    const createMutation = (
        value: TData | null,
        baseValue: TData | null,
        message?: string,
        snapshotTransaction?: object,
        execution?: ClaimedAutomergeStorageWrite,
        metadata: TWriteMetadata | null = null,
        baseDocumentPresence?: CrdtSlotPresence
    ): AutomergeStorageMutationInput | null => {
        const port = getAutomergeStoragePort();
        if (!port) {
            return null;
        }

        if (!port.hasDoc(docId)) {
            return null;
        }

        const crdtValue = value !== null && toCrdt ? toCrdt(value) : value;
        // The base is narrowed the same way the value is, so the two describe
        // the same fields and a deletion can be told from a field this writer
        // never carried.
        const crdtBaseValue = baseValue !== null && toCrdt ? toCrdt(baseValue) : baseValue;

        return {
            docId,
            key,
            changeFn: (doc) => {
                validateBeforeMutation?.({ doc, key, metadata });
                if (mutateCrdtWithMetadata) {
                    runMetadataMutation(
                        mutateCrdtWithMetadata,
                        () => decodeDocumentValue(doc) ?? null,
                        () => ({
                            doc,
                            key,
                            baseValue: crdtBaseValue,
                            value: crdtValue === null ? null : toDocSafe(crdtValue as TData),
                            metadata,
                            reconcile: (nextValue, nextBaseValue) => {
                                const nextCrdtValue = nextValue !== null && toCrdt ? toCrdt(nextValue) : nextValue;
                                if (nextCrdtValue === null) {
                                    delete doc[key];
                                    return;
                                }
                                reconcileCrdtSlot({
                                    doc,
                                    key,
                                    baseValue: nextBaseValue,
                                    value: toDocSafe(nextCrdtValue),
                                    identityByField: crdtEntityIdentity,
                                    documentPresence: baseDocumentPresence,
                                });
                            },
                        })
                    );
                    return;
                }
                if (crdtValue === null) {
                    delete doc[key];
                    return;
                }
                if (mutateCrdt) {
                    mutateCrdt({
                        doc,
                        key,
                        baseValue: crdtBaseValue,
                        value: toDocSafe(crdtValue as TData),
                    });
                    return;
                }
                reconcileCrdtSlot({
                    doc,
                    key,
                    baseValue: crdtBaseValue,
                    value: toDocSafe(crdtValue),
                    identityByField: crdtEntityIdentity,
                    documentPresence: baseDocumentPresence,
                });
            },
            message,
            snapshotTransaction,
            didApply: () => {
                if (execution && !execution.isCurrent()) {
                    throw new Error('Automerge storage execution was invalidated during publication');
                }
                absencePresentation = value === null ? 'null' : 'default';
            },
            isCurrent: execution?.isCurrent,
        };
    };

    const readRawDocumentValues = (document: AutomergeStorageReadableDoc): readonly unknown[] | undefined => {
        const rawValue = document[key];
        if (rawValue === undefined) {
            return undefined;
        }
        let incomingValues: readonly unknown[] = [rawValue];
        if (resolveConflicts || resolveCrdtConflicts) {
            const conflicts = getConflicts(document as Doc<AutomergeStorageReadableDoc>, key);
            if (conflicts) {
                incomingValues = Object.entries(conflicts)
                    .sort(([leftActor], [rightActor]) => leftActor.localeCompare(rightActor))
                    .map(([, conflictValue]) => conflictValue);
            }
        }
        return incomingValues;
    };

    const decodeClonedValues = (rawValues: readonly unknown[]): TData | undefined => {
        const normalizedValues = fromCrdt ? rawValues.map((raw) => fromCrdt(raw as TData)) : (rawValues as TData[]);
        const firstValue = normalizedValues[0];
        if (firstValue === undefined) {
            return undefined;
        }
        if (resolveCrdtConflicts && rawValues.length > 1) {
            return resolveCrdtConflicts(rawValues);
        }
        if (resolveConflicts && normalizedValues.length > 1) {
            return resolveConflicts(normalizedValues);
        }
        return firstValue;
    };

    const decodeDocumentValue = (document: AutomergeStorageReadableDoc): TData | undefined => {
        const incomingValues = readRawDocumentValues(document);
        if (!incomingValues) {
            return undefined;
        }
        return decodeClonedValues(JSON.parse(JSON.stringify(incomingValues)) as unknown[]);
    };

    type FieldRebaseSides = {
        toDurable: (value: TData) => Partial<TData>;
        pendingValue: TData & object;
        authorityValue: TData & object;
    };

    const mergePartialAuthority = (localValue: TData | null, authorityValue: TData): TData => {
        if (toCrdt && localValue !== null && typeof localValue === 'object' && typeof authorityValue === 'object') {
            return { ...localValue, ...authorityValue };
        }
        return authorityValue;
    };

    /**
     * A pending write's visible value rebased over fresh document authority:
     * the durable fields follow `rebaseDurableFields`, and runtime fields are
     * not durable, so the document owns them. Without a trusted base nothing
     * is known about the write's own edits and the document wins whole.
     *
     * The rebase of the pending writes behind a refused write follows this
     * rule, and so does a toCrdt slot's hydrate whose flush `projectPendingFlush`
     * cannot replay or replays into a value the store guard rejects; both
     * re-anchor the write at the authority they absorbed.
     *
     * The merge is per field, so two edits that are each valid alone can merge
     * into a combination a store's inbound sanitizer rejects (a loop whose start
     * one side moved past the end the other side moved). The sanitizer then
     * rebuilds the fields from defaults, and the re-anchored write would flush
     * those defaults over the document. `guardFieldRebase` therefore drops the
     * field merge for the document whole whenever the guard changes a durable
     * field, so a rebase never authors a value the sanitizer produced.
     */
    const rebasePendingOverAuthority = (input: FieldRebaseSides & { trustedBaseValue: TData | null }): TData => {
        const { toDurable, pendingValue, trustedBaseValue, authorityValue } = input;
        if (trustedBaseValue === null) {
            return { ...pendingValue, ...authorityValue };
        }
        return {
            ...pendingValue,
            ...authorityValue,
            ...rebaseDurableFields({
                base: toDurable(trustedBaseValue),
                pending: toDurable(pendingValue),
                authority: toDurable(authorityValue),
                sameValue: sameDurableValue,
            }),
        };
    };

    const keepLocalRuntimeState = (
        authorityValue: TData | null,
        localValue: TData | null,
        options: StorageHydrateOptions | undefined
    ): TData | null => {
        if (!options?.keepLocalRuntimeState || !projectCommittedLocalState) {
            return authorityValue;
        }
        if (authorityValue === null || localValue === null) {
            return authorityValue;
        }
        return projectCommittedLocalState({ authorityValue, localValue });
    };

    const guardInboundValue = (value: TData | null, purpose: 'baseline' | 'visible'): TData | null => {
        if (!inboundProjector) {
            return value;
        }
        return inboundProjector({ value, purpose });
    };

    /** The guarded merge, or null when the guard changed a durable field of it. */
    const guardMergeUnchanged = (toDurable: FieldRebaseSides['toDurable'], merged: TData | null): TData | null => {
        const guardedValue = guardInboundValue(merged, 'visible');
        if (merged === null || guardedValue === null || !sameDurableValue(toDurable(guardedValue), toDurable(merged))) {
            return null;
        }
        return guardedValue;
    };

    const guardFieldRebase = (sides: FieldRebaseSides, rebasedValue: TData | null): TData | null => {
        const { toDurable, pendingValue, authorityValue } = sides;
        return (
            guardMergeUnchanged(toDurable, rebasedValue) ??
            guardInboundValue({ ...pendingValue, ...authorityValue }, 'visible')
        );
    };

    const getWriteContext = (): AutomergeStorageWriteContext => {
        if (activeAutomergeStorageTransaction) {
            assertAutomergeStorageTransactionOpen(activeAutomergeStorageTransaction);
            return { ...activeAutomergeStorageTransaction, scoped: true };
        }

        const unscopedPending = unscopedCommitOwner ? pendingWritesByOwner.get(unscopedCommitOwner) : undefined;
        if (unscopedPending?.claimedExecution) {
            unscopedCommitOwner = undefined;
        }
        unscopedCommitOwner ??= Object.freeze({});
        return {
            commitOwner: unscopedCommitOwner,
            messageOptions: undefined,
            scoped: false,
            snapshotTransaction: undefined,
        };
    };

    const preparePendingWrite = (
        pending: AdapterPendingWrite,
        execution: ClaimedAutomergeStorageWrite,
        frozen: Pick<
            AdapterPendingWrite,
            'baseDocumentPresence' | 'baseValue' | 'message' | 'metadata' | 'revision' | 'value'
        >
    ): PendingWritePreparation => {
        if (pendingWritesByOwner.get(pending.write.commitOwner) !== pending || pending.claimedExecution !== execution) {
            // A newer pending already owns this slot; this one is inert and
            // its terminal is a no-op either way.
            return { status: 'defer' };
        }
        if (pending.rafId !== null) {
            cancelAnimationFrame(pending.rafId);
            pending.rafId = null;
        }
        // Superseded-write guard for UNSCOPED pendings: an rAF-deferred write
        // whose last set() predates the newest committed value would, on its
        // late flush, revert the CRDT slot — and recordCommittedWrite would
        // then surface the older value as the cache (the GrooveDropTarget
        // cache race: a pre-save write's slow rAF flush landed after the
        // save's scoped commit and dropped the just-committed template).
        // Scoped pendings are exempt: transaction commit order is deliberate
        // terminal order (compensating transactions legitimately commit older
        // values last).
        // Installing a hook does not make every write journaled. A null
        // capture keeps ordinary supersession; even an empty journal is intent.
        if (!pending.scoped && frozen.metadata === null && frozen.revision < committedSetRevision) {
            return { status: 'abandon' };
        }

        const port = getAutomergeStoragePort();
        if (!port) {
            // The CRDT is not wired yet (store seeded from initialData before
            // bootstrap). Nothing has ever committed, so the seeded value is
            // the only state the app has — drop the write, keep the value.
            return { status: 'defer' };
        }
        if (!port.hasDoc(docId)) {
            // Before this adapter has observed project authority, an absent
            // document means there is no authority yet. Keep bootstrap defaults
            // and other pre-project state visible regardless of which animation
            // frame the port became available on.
            if (!hasObservedDocumentAuthority) {
                return { status: 'defer' };
            }
            // Audit CC-5 — once authoritative state has existed, a missing
            // document means this optimistic write belongs to outgoing truth.
            return { status: 'abandon' };
        }

        hasObservedDocumentAuthority = true;

        const mutation = createMutation(
            frozen.value,
            frozen.baseValue,
            frozen.message,
            pending.write.snapshotTransaction,
            execution,
            frozen.metadata,
            frozen.baseDocumentPresence
        );
        if (!mutation) {
            return { status: 'defer' };
        }
        if (pending.prepared) {
            mutation.prepared = {
                ...pending.prepared,
                owner: pending.write.commitOwner,
                matches: () =>
                    pending.prepared?.matches() === true &&
                    frozen.revision === pending.revision &&
                    frozen.value === pending.value &&
                    frozen.baseValue === pending.baseValue &&
                    frozen.message === pending.message &&
                    frozen.metadata === null &&
                    frozen.baseDocumentPresence === pending.baseDocumentPresence,
            };
        }
        return { status: 'ready', mutation };
    };

    const releasePendingWrite = (pending: AdapterPendingWrite): boolean => {
        if (pendingWritesByOwner.get(pending.write.commitOwner) !== pending) {
            return false;
        }
        if (pending.rafId !== null) {
            cancelAnimationFrame(pending.rafId);
            pending.rafId = null;
        }
        pending.prepared?.candidate.discard();
        pendingAutomergeStorageWrites.delete(pending.write);
        pendingWritesByOwner.delete(pending.write.commitOwner);
        pending.claimedExecution = null;
        pending.snapshotWaitToken = null;
        if (unscopedCommitOwner === pending.write.commitOwner) {
            unscopedCommitOwner = undefined;
        }
        return true;
    };

    const setPendingView = (value: TData | null, documentView: TData | undefined): void => {
        for (const pending of pendingWritesByOwner.values()) {
            pending.value = value;
            if (documentView !== undefined) {
                pending.baseValue = documentView;
                pending.baseDocumentPresence = captureBaseDocumentPresence();
                pending.flushBaseUnknown = false;
            }
        }
    };

    const reprojectCommittedValue = (): TData | undefined => {
        if (!options?.reprojectCommittedOnAbort || committedCacheIsDeferred || committedCacheValue === null) {
            return undefined;
        }
        const document = getAutomergeStoragePort()?.getDoc(docId);
        if (document === undefined) {
            return undefined;
        }
        try {
            const decoded = decodeDocumentValue(document);
            if (decoded === undefined) {
                return undefined;
            }
            const baseline = guardInboundValue(decoded, 'baseline');
            const reprojected = keepLocalRuntimeState(baseline, cachedValue, { keepLocalRuntimeState: true });
            committedAuthorityDocument = document;
            forgetLastHydratedDocument();
            if (!sameDurableValue(reprojected, committedCacheValue)) {
                committedCacheValue = reprojected;
            }
            return decoded;
        } catch (error) {
            logger.warn('[AutomergeStorage] abort re-projection failed:', error);
            return undefined;
        }
    };

    const abortPendingWrite = (pending: AdapterPendingWrite): void => {
        if (!releasePendingWrite(pending)) {
            return;
        }
        const visibleBefore = cachedValue;
        const documentView = reprojectCommittedValue();
        if (documentView !== undefined && pendingWritesByOwner.size > 0 && options?.reprojectPendingView) {
            setPendingView(options.reprojectPendingView(), documentView);
        }
        recomputeCachedValue();
        if (!Object.is(visibleBefore, cachedValue) && !sameDurableValue(visibleBefore, cachedValue)) {
            notifyDeferredChange();
        }
    };

    /**
     * Issue #4109 — a deferred write becomes the effective committed baseline. It is fallback only: never written
     * through the port (only a later genuine store write persists it), and never a write's base (a derived write
     * flushes with an unknown base, every field its delta; #5268). A commit, hydrate or projection reset replaces it
     * wholesale; pending writes outrank it by revision; a pending older than the baseline is inert when released.
     */
    const retainDeferredBaseline = (pending: AdapterPendingWrite): void => {
        if (pending.revision <= committedCacheRevision) {
            return;
        }
        committedCacheValue = pending.value;
        committedCacheIsDeferred = true;
        committedAuthorityDocument = undefined;
        committedCacheRevision = pending.revision;
        forgetLastHydratedDocument();
    };

    const deferPendingWrite = (pending: AdapterPendingWrite): void => {
        if (!releasePendingWrite(pending)) {
            return;
        }
        retainDeferredBaseline(pending);
    };

    const recomputeCachedValue = (localValue: TData | null = null): void => {
        let visibleValue = committedCacheValue;
        let visibleRevision = committedCacheRevision;
        for (const remaining of pendingWritesByOwner.values()) {
            if (remaining.revision > visibleRevision) {
                visibleValue = remaining.value;
                visibleRevision = remaining.revision;
            }
        }
        cachedValue =
            preserveLocalRuntimeStateOnRecompute &&
            projectCommittedLocalState &&
            visibleValue !== null &&
            localValue !== null
                ? projectCommittedLocalState({ authorityValue: visibleValue, localValue })
                : visibleValue;
        cachedRevision = visibleRevision;
    };

    const projectLocalRuntimeUpdate = (value: TData, previousValue: TData): void => {
        if (!preserveLocalRuntimeStateOnRecompute || !projectCommittedLocalState) {
            return;
        }
        const project = (authorityValue: TData): TData =>
            projectCommittedLocalState({ authorityValue, localValue: value, previousLocalValue: previousValue });
        // Only an explicit local edit survives an owner's abort. Its other
        // provisional runtime fields still belong to that owner's value.
        if (committedCacheValue !== null) {
            committedCacheValue = project(committedCacheValue);
        }
        for (const pending of pendingWritesByOwner.values()) {
            if (pending.value !== null) {
                pending.value = project(pending.value);
            }
        }
    };

    type ProjectCachedValueOptions = { readonly retireDeferredBaseline?: boolean; readonly reprojectPending?: boolean };
    const reprojectPendingValues = (value: TData | null, projectionOptions?: ProjectCachedValueOptions): void => {
        if (!projectionOptions?.reprojectPending || pendingWritesByOwner.size === 0) {
            return;
        }
        try {
            const document = getAutomergeStoragePort()?.getDoc(docId);
            setPendingView(value, document === undefined ? undefined : decodeDocumentValue(document));
        } catch (error) {
            logger.warn('[AutomergeStorage] pending view base decode failed:', error);
            setPendingView(value, undefined);
        }
    };
    const projectCachedValue = (value: TData | null, notify: boolean, options?: ProjectCachedValueOptions): void => {
        const visibleBefore = cachedValue;
        const visiblePending = [...pendingWritesByOwner.values()].find(
            (pending) => pending.revision === cachedRevision
        );
        if (visiblePending) {
            visiblePending.value = value;
        } else {
            committedCacheValue = value;
            absencePresentation = value === null ? 'null' : 'default';
        }
        reprojectPendingValues(value, options);
        if (options?.retireDeferredBaseline === true && committedCacheIsDeferred) {
            committedCacheValue = value;
            committedCacheIsDeferred = false;
            absencePresentation = value === null ? 'null' : 'default';
        }
        recomputeCachedValue(value);
        if (notify && !Object.is(visibleBefore, cachedValue)) {
            notifyDeferredChange();
        }
    };

    const settleStaleCommittedWrite = (pending: AdapterPendingWrite, claimRevision: number): void => {
        if (!releasePendingWrite(pending)) {
            return;
        }
        const visibleBefore = cachedValue;
        committedCacheRevision = Math.max(committedCacheRevision, claimRevision);
        committedSetRevision = Math.max(committedSetRevision, claimRevision);
        const baseDocumentPresence = captureBaseDocumentPresence();
        for (const remaining of pendingWritesByOwner.values()) {
            remaining.baseValue = committedCacheValue;
            remaining.baseDocumentPresence = baseDocumentPresence;
            remaining.flushBaseUnknown = false;
        }
        recomputeCachedValue();
        if (!Object.is(visibleBefore, cachedValue)) {
            notifyDeferredChange();
        }
    };

    const rebasePendingWritesAfterConflict = (
        refusedPending: AdapterPendingWrite,
        claimRevision: number,
        authorityValue: TData | null,
        document: AutomergeStorageReadableDoc,
        isCurrentAuthority: () => boolean
    ): void => {
        let projectedValue = authorityValue;
        const successors = [...pendingWritesByOwner.values()]
            .filter((candidate) => candidate !== refusedPending && candidate.revision > claimRevision)
            .sort((left, right) => left.revision - right.revision);
        for (const successor of successors) {
            const successorRevision = successor.revision;
            const isCurrentSuccessor = (): boolean =>
                isCurrentAuthority() &&
                pendingWritesByOwner.get(successor.write.commitOwner) === successor &&
                successor.revision === successorRevision;
            if (!isCurrentSuccessor()) {
                continue;
            }

            let rebasedValue = successor.value;
            let fieldRebase: FieldRebaseSides | null = null;
            if (rebasePending && projectedValue !== null) {
                rebasedValue = rebasePending({
                    baseValue: successor.baseValue,
                    pendingValue: successor.value,
                    hydratedValue: projectedValue,
                    document,
                    metadata: successor.metadata === null ? null : metadataJournal.freeze(successor.metadata),
                    flushBaseUnknown: successor.flushBaseUnknown,
                    baseDocumentPresence: successor.baseDocumentPresence,
                });
            } else if (
                toCrdt &&
                successor.value !== null &&
                typeof successor.value === 'object' &&
                typeof projectedValue === 'object' &&
                projectedValue !== null
            ) {
                fieldRebase = { toDurable: toCrdt, pendingValue: successor.value, authorityValue: projectedValue };
                rebasedValue = rebasePendingOverAuthority({
                    ...fieldRebase,
                    trustedBaseValue: successor.flushBaseUnknown ? null : successor.baseValue,
                });
            }
            if (!isCurrentSuccessor()) {
                continue;
            }
            const acceptedValue = fieldRebase
                ? guardFieldRebase(fieldRebase, rebasedValue)
                : guardInboundValue(rebasedValue, 'visible');
            if (!isCurrentSuccessor()) {
                continue;
            }
            if (rebasePending || fieldRebase) {
                successor.baseValue = projectedValue;
                successor.baseDocumentPresence = captureBaseDocumentPresence();
                successor.flushBaseUnknown = false;
            }
            successor.value = acceptedValue;
            projectedValue = acceptedValue;
        }
    };

    const recordWriteConflictAuthority = (pending: AdapterPendingWrite, claimRevision: number): void => {
        const execution = pending.claimedExecution;
        if (!execution?.isCurrent()) {
            return;
        }
        const generation = projectionGeneration;
        const projectionEpoch = acceptedAuthorityEpoch;
        const isCurrentProjection = (): boolean =>
            execution.isCurrent() && projectionGeneration === generation && acceptedAuthorityEpoch === projectionEpoch;
        const document = getAutomergeStoragePort()?.getDoc(docId);
        if (!document || !isCurrentProjection()) {
            return;
        }
        const decoded = decodeDocumentValue(document);
        if (!isCurrentProjection()) {
            return;
        }
        let projected: TData | null;
        if (decoded === undefined) {
            projected =
                absencePresentation === 'null'
                    ? null
                    : guardInboundValue(hydrateMissing ? toDocSafe(hydrateMissing()) : null, 'baseline');
        } else {
            projected = guardInboundValue(mergePartialAuthority(cachedValue, decoded), 'baseline');
        }
        if (!isCurrentProjection()) {
            return;
        }
        if (preserveLocalRuntimeStateOnRecompute && projected !== null && committedCacheValue !== null) {
            projected = keepLocalRuntimeState(projected, committedCacheValue, { keepLocalRuntimeState: true });
        }
        hasObservedDocumentAuthority = true;
        committedCacheValue = projected;
        committedAuthorityDocument = document;
        committedCacheIsDeferred = false;
        forgetLastHydratedDocument();
        // The claim was refused, so it advances the visible authority baseline
        // only through the value it had captured. It did not publish a local
        // set and therefore cannot supersede owners authored after that set.
        committedCacheRevision = Math.max(committedCacheRevision, claimRevision);
        if (decoded !== undefined) {
            absencePresentation = 'default';
        }
        acceptedAuthorityEpoch += 1;
        const conflictAuthorityEpoch = acceptedAuthorityEpoch;
        rebasePendingWritesAfterConflict(
            pending,
            claimRevision,
            decoded ?? projected,
            document,
            () =>
                execution.isCurrent() &&
                projectionGeneration === generation &&
                acceptedAuthorityEpoch === conflictAuthorityEpoch
        );
    };

    const recordCommittedWrite = (pending: AdapterPendingWrite, claimRevision: number): void => {
        const execution = pending.claimedExecution;
        if (!execution || !execution.isCurrent()) {
            return;
        }
        const projectionEpoch = acceptedAuthorityEpoch;
        const generation = projectionGeneration;
        const isCurrentProjection = (): boolean =>
            execution.isCurrent() && projectionGeneration === generation && acceptedAuthorityEpoch === projectionEpoch;
        const port = getAutomergeStoragePort();
        const document = port?.getDoc(docId);
        if (!document) {
            throw new Error(`Automerge storage committed document is unavailable: ${docId}`);
        }
        if (!isCurrentProjection()) {
            settleStaleCommittedWrite(pending, claimRevision);
            return;
        }

        const decoded = decodeDocumentValue(document);
        if (!isCurrentProjection()) {
            settleStaleCommittedWrite(pending, claimRevision);
            return;
        }
        // A later owner may already be visible. Only this owner's view (with
        // explicit local edits projected into it) belongs in its committed baseline.
        const localValue = preserveLocalRuntimeStateOnRecompute ? pending.value : cachedValue;
        const projectionPurpose = pending.revision === cachedRevision ? 'visible' : 'baseline';
        let projected: TData | null;
        if (decoded === undefined) {
            projected =
                absencePresentation === 'null'
                    ? null
                    : guardInboundValue(hydrateMissing ? toDocSafe(hydrateMissing()) : null, projectionPurpose);
        } else {
            projected = guardInboundValue(mergePartialAuthority(localValue, decoded), projectionPurpose);
            if (!isCurrentProjection()) {
                settleStaleCommittedWrite(pending, claimRevision);
                return;
            }
            const currentLocalValue = preserveLocalRuntimeStateOnRecompute ? pending.value : cachedValue;
            if (projected !== null && currentLocalValue !== null && projectCommittedLocalState) {
                projected = projectCommittedLocalState({ authorityValue: projected, localValue: currentLocalValue });
            }
        }
        if (!isCurrentProjection()) {
            settleStaleCommittedWrite(pending, claimRevision);
            return;
        }
        if (!releasePendingWrite(pending)) {
            return;
        }
        const visibleBefore = cachedValue;

        hasObservedDocumentAuthority = true;
        committedCacheValue = projected;
        committedAuthorityDocument = document;
        committedCacheIsDeferred = false;
        forgetLastHydratedDocument();
        committedCacheRevision = Math.max(committedCacheRevision, claimRevision);
        committedSetRevision = Math.max(committedSetRevision, claimRevision);
        if (decoded !== undefined) {
            absencePresentation = 'default';
        }
        acceptedAuthorityEpoch += 1;
        const baseDocumentPresence = captureBaseDocumentPresence();
        for (const remaining of pendingWritesByOwner.values()) {
            remaining.baseValue = projected;
            remaining.baseDocumentPresence = baseDocumentPresence;
            remaining.flushBaseUnknown = false;
        }
        recomputeCachedValue();
        if (!Object.is(visibleBefore, cachedValue)) {
            notifyDeferredChange();
        }
    };

    const createPendingWrite = (
        context: AutomergeStorageWriteContext,
        initialMetadata: TWriteMetadata | null
    ): AdapterPendingWrite => {
        // The first write in this adapter/transaction group owns its coalesced message.
        let pending: AdapterPendingWrite | undefined;
        const getPending = (): AdapterPendingWrite => {
            if (!pending) {
                throw new Error('Automerge storage pending write was not initialized');
            }
            return pending;
        };
        const write: PendingAutomergeStorageWrite = {
            abort: () => abortPendingWrite(getPending()),
            commitOwner: context.commitOwner,
            // Audit CC-5 — the deferred terminal. The write is dropped but
            // its value stays visible: the value is retained as the effective
            // committed baseline (issue #4109), so later recomputes fall back
            // to it until a genuine commit, hydrate, or projection reset
            // supersedes it. The retention is cache-level only and is never
            // written through the port. A write whose value is *not* truth
            // takes `abort` instead, so the cache can never keep serving a
            // write that will never land.
            didDefer: () => deferPendingWrite(getPending()),
            docId,
            claim: () => {
                const current = getPending();
                if (
                    pendingWritesByOwner.get(current.write.commitOwner) !== current ||
                    current.claimedExecution !== null
                ) {
                    return null;
                }
                const frozen = {
                    baseDocumentPresence: current.baseDocumentPresence,
                    // A pending whose base no longer describes the target
                    // document flushes as a full-value write: null here means
                    // "every field is this writer's delta", never "the writer
                    // saw an empty document".
                    baseValue: current.flushBaseUnknown ? null : current.baseValue,
                    message: current.message,
                    metadata: current.metadata === null ? null : metadataJournal.freeze(current.metadata),
                    revision: current.revision,
                    value: current.value,
                };
                const execution: ClaimedAutomergeStorageWrite = {
                    abort: () => abortPendingWrite(current),
                    commitOwner: context.commitOwner,
                    didCommit: () => recordCommittedWrite(current, frozen.revision),
                    didConflict: () => recordWriteConflictAuthority(current, frozen.revision),
                    didDefer: () => deferPendingWrite(current),
                    docId,
                    isCurrent: () =>
                        pendingWritesByOwner.get(current.write.commitOwner) === current &&
                        current.claimedExecution === execution,
                    prepare: () => preparePendingWrite(current, execution, frozen),
                    releaseClaim: () => {
                        if (current.claimedExecution === execution) {
                            current.claimedExecution = null;
                        }
                    },
                    scoped: context.scoped,
                    snapshotTransaction: context.snapshotTransaction,
                };
                current.claimedExecution = execution;
                return execution;
            },
            scoped: context.scoped,
            notePortChange: () => {
                const current = getPending();
                if (pendingWritesByOwner.get(current.write.commitOwner) !== current) {
                    return;
                }
                current.baseDocumentPresence = undefined;
                current.flushBaseUnknown = true;
            },
            snapshotTransaction: context.snapshotTransaction,
        };
        pending = {
            baseDocumentPresence: captureBaseDocumentPresence(),
            baseValue: cachedValue,
            // A base derived from a retained deferred baseline describes no
            // document (#4109, #5268).
            flushBaseUnknown: committedCacheIsDeferred,
            metadata: initialMetadata,
            message: resolveAutomergeStorageMessage(context.messageOptions),
            rafId: null,
            revision: cachedRevision,
            scoped: context.scoped,
            snapshotWaitToken: null,
            value: cachedValue,
            write,
            claimedExecution: null,
        };
        pendingWritesByOwner.set(context.commitOwner, pending);
        pendingAutomergeStorageWrites.add(write);
        schedulePendingWrite(pending);
        return pending;
    };

    const waitForSnapshotAndRetry = (pending: AdapterPendingWrite): void => {
        if (pending.snapshotWaitToken !== null) {
            return;
        }
        const token = Object.freeze({});
        const generation = projectionGeneration;
        pending.snapshotWaitToken = token;
        void waitForAutomergeSnapshotTransaction()
            .then(() => {
                if (
                    projectionGeneration !== generation ||
                    pending.snapshotWaitToken !== token ||
                    pendingWritesByOwner.get(pending.write.commitOwner) !== pending
                ) {
                    return;
                }
                pending.snapshotWaitToken = null;
                schedulePendingWrite(pending);
            })
            .catch((error: unknown) => {
                if (pending.snapshotWaitToken === token) {
                    pending.snapshotWaitToken = null;
                }
                logger.warn('[AutomergeStorage] Snapshot wait failed; deferred write remains pending:', error);
            });
    };

    const schedulePendingWrite = (pending: AdapterPendingWrite): void => {
        if (
            pending.rafId !== null ||
            pending.snapshotWaitToken !== null ||
            pendingWritesByOwner.get(pending.write.commitOwner) !== pending
        ) {
            return;
        }
        pending.rafId = requestAnimationFrame(() => {
            pending.rafId = null;
            try {
                flushAutomergeStorageWriteOwner(pending.write);
            } catch (error) {
                if (error instanceof AutomergeStorageSnapshotTransactionBlockedError) {
                    waitForSnapshotAndRetry(pending);
                    return;
                }
                logger.warn('[AutomergeStorage] CRDT write failed, in-memory state still updated:', error);
            }
        });
    };

    /**
     * Flush this adapter's unscoped write before a scoped transaction's first write commits on top of it. The scoped
     * write's base came from the cache, which includes the predecessor's value; leaving it pending would make the
     * document lack content both base and desired carry, so the reconciler's ownership law (#4858) would read it as
     * "no delta of this writer's own" and skip it, stranding the predecessor's edit. Landing it first makes the scoped
     * write reconcile against a document that already holds what its base holds, so its skip decisions describe
     * reality. Its document mutation is attributed to the scoped transaction that demanded it: it is its own
     * synchronous preparation, whose content the base carries, so mutation-epoch observers must count it as this
     * transaction's work. Left unowned, the epoch moves outside the transaction and
     * `captureProjectMutationAuthorization` reads the writer's own preparation as a foreign project change: a plugin
     * capture revoked its own execution authority after its handler ran, and accepted runtime state never reached the
     * document.
     */
    const settleUnscopedPredecessor = (attributedTo: object | undefined): void => {
        const commitOwner = unscopedCommitOwner;
        if (!commitOwner) {
            return;
        }
        const pending = pendingWritesByOwner.get(commitOwner);
        if (!pending) {
            return;
        }
        try {
            flushAutomergeStorageWriteOwner(pending.write, attributedTo);
        } catch (error) {
            if (
                error instanceof AutomergeStorageFlushError &&
                error.failure instanceof AutomergeStorageWriteConflictError
            ) {
                throw error.failure;
            }
            throw error;
        }
    };

    const prepareScopedValueAfterPredecessor = (
        context: AutomergeStorageWriteContext,
        intendedValue: TData | null,
        intentBase: TData | null,
        metadata: TWriteMetadata | null
    ): TData | null => {
        if (!context.scoped) {
            return intendedValue;
        }
        if (pendingWritesByOwner.has(context.commitOwner)) {
            return intendedValue;
        }
        const predecessorOwner = unscopedCommitOwner;
        if (!predecessorOwner || !pendingWritesByOwner.has(predecessorOwner)) {
            return intendedValue;
        }
        settleUnscopedPredecessor(context.commitOwner);
        // The snapshot must describe the document the rebase will reconcile
        // over: the settlement may have just added or removed nodes.
        const intentBaseDocumentPresence = captureBaseDocumentPresence();
        if (!writeMetadata || !rebasePending) {
            return intendedValue;
        }
        if (cachedValue === null) {
            return intendedValue;
        }
        const rebased = rebasePending({
            baseValue: intentBase,
            pendingValue: intendedValue,
            hydratedValue: cachedValue,
            document: committedAuthorityDocument,
            metadata,
            flushBaseUnknown: false, // the new intent's base is this settled visible value
            baseDocumentPresence: intentBaseDocumentPresence,
        });
        return guardInboundValue(
            keepLocalRuntimeState(rebased, intendedValue, { keepLocalRuntimeState: true }),
            'visible'
        );
    };

    const assertWriteAdmissionCurrent = (
        context: AutomergeStorageWriteContext,
        admittedProjectionGeneration: number
    ): void => {
        const scopedOwnerClosed = context.scoped && !openAutomergeStorageCommitOwners.has(context.commitOwner);
        if (projectionGeneration !== admittedProjectionGeneration || scopedOwnerClosed) {
            throw new AutomergeStorageWriteConflictError(
                `Automerge storage write admission expired during preparation: ${docId}:${key}`
            );
        }
    };

    /**
     * Audit CC-2 — drop this projection so the outgoing project's value cannot
     * survive an authority switch. Pending writes are released (never flushed:
     * they belong to the replaced document), and the cache falls back to the
     * store's declared default.
     */
    const resetProjection = (): void => {
        projectionGeneration += 1;
        for (const pending of [...pendingWritesByOwner.values()]) {
            releasePendingWrite(pending);
        }
        const visibleBefore = cachedValue;
        const generation = projectionGeneration;
        const projectionEpoch = acceptedAuthorityEpoch;
        const defaultValue = hydrateMissing ? toDocSafe(hydrateMissing()) : null;
        if (projectionGeneration !== generation || acceptedAuthorityEpoch !== projectionEpoch) {
            return;
        }

        hasObservedDocumentAuthority = true;
        committedCacheValue = defaultValue;
        committedAuthorityDocument = undefined;
        committedCacheIsDeferred = false;
        committedCacheRevision = ++nextRevision;
        committedSetRevision = committedCacheRevision;
        absencePresentation = 'default';
        cachedValue = defaultValue;
        cachedRevision = committedCacheRevision;
        lastHydratedJson = null;
        lastHydratedHeads = null;
        acceptedAuthorityEpoch += 1;
        if (!Object.is(visibleBefore, cachedValue)) {
            notifyDeferredChange();
        }
    };

    const adapter: AutomergeStorageAdapter<TData, TWriteMetadata> = {
        prepareSet(scope, requestedValue, stageValue, preparationOptions) {
            const captured = scope ? preparationScopes.get(scope) : undefined;
            const port = getAutomergeStoragePort();
            if (
                !captured ||
                !port?.cloneDocForMutation ||
                !port.mutateDocValidated ||
                writeMetadata ||
                resolveConflicts ||
                resolveCrdtConflicts ||
                rebasePending ||
                isLocalRuntimeStateUpdate ||
                projectCommittedLocalState ||
                preserveLocalRuntimeStateOnRecompute ||
                mutateCrdtWithMetadata ||
                mutateCrdt ||
                toCrdt ||
                fromCrdt ||
                committedCacheIsDeferred ||
                pendingWritesByOwner.size > 0 ||
                activeAutomergeStoragePreview ||
                captured.transaction.publicationMetadata.has(docId)
            ) {
                return undefined;
            }
            assertAutomergeStorageTransactionOpen(captured.transaction);
            const transaction = captured.transaction;
            const cloneDocForMutation = port.cloneDocForMutation;
            const originalDoc = port.getDoc(docId);
            if (!originalDoc) {
                return undefined;
            }
            const value = toDocSafe(requestedValue);
            const valueJson = JSON.stringify(value);
            const baseValue = cachedValue;
            const baseJson = JSON.stringify(baseValue);
            const presence = captureBaseDocumentPresence();
            const presenceJson = JSON.stringify(presence);
            const revision = nextRevision + 1;
            const previousCachedRevision = cachedRevision;
            const generation = projectionGeneration;
            const epoch = acceptedAuthorityEpoch;
            let discarded = false;
            let staged = false;
            let cloned: PreparedStorageClone | undefined;
            let candidate: PreparedStorageCandidate | undefined;
            const storageIsCurrent = (): boolean =>
                !discarded &&
                !staged &&
                transaction.lifecycle === 'open' &&
                getAutomergeStoragePort() === port &&
                port.getDoc(docId) === originalDoc &&
                projectionGeneration === generation &&
                acceptedAuthorityEpoch === epoch &&
                cachedRevision === previousCachedRevision &&
                nextRevision + 1 === revision &&
                cachedValue === baseValue &&
                JSON.stringify(baseValue) === baseJson &&
                pendingWritesByOwner.size === 0 &&
                !transaction.publicationMetadata.has(docId);
            const isCurrent = (): boolean =>
                storageIsCurrent() && (candidate?.isCurrent() ?? cloned?.isCurrent() ?? true);
            const assertCurrent = (): void => {
                if (!isCurrent()) {
                    throw new Error('Prepared Automerge set changed during preparation');
                }
            };
            const mutation = createMutation(
                value,
                baseValue,
                captured.message,
                transaction.snapshotTransaction,
                undefined,
                null,
                presence
            );
            if (!storageIsCurrent()) {
                throw new Error('Prepared Automerge set changed while planning its mutation');
            }
            if (!mutation) {
                return undefined;
            }
            const canonicalMutation: CanonicalStorageSlotMutation | undefined =
                !crdtEntityIdentity &&
                isCanonicalJsonValue(baseValue) &&
                (captured.message === undefined || typeof captured.message === 'string')
                    ? { kind: 'canonical-json-slot-v1', key, baseValue, value, documentPresence: presence }
                    : undefined;
            if (preparationOptions && !canonicalMutation) {
                return undefined;
            }
            const changeFn = canonicalMutation
                ? (draft: AutomergeStorageMutableDoc) => applyCanonicalStorageSlotMutation(draft, canonicalMutation)
                : createAutomergeStorageChangeFn([mutation], true, () => undefined);
            return {
                isCurrent,
                get requestMaterialization() {
                    const request = cloned?.requestMaterialization;
                    if (!request) {
                        return undefined;
                    }
                    return (signal: AbortSignal): Promise<void> => {
                        const started = performance.now();
                        try {
                            assertCurrent();
                            return runWithAutomergeStorageMutationOwner(transaction.commitOwner, () => request(signal));
                        } finally {
                            performance.measure('automerge-storage-materialization-handoff-task', {
                                start: started,
                                end: performance.now(),
                            });
                            performance.clearMeasures('automerge-storage-materialization-handoff-task');
                        }
                    };
                },
                clone: () => {
                    assertCurrent();
                    if (cloned || candidate) {
                        throw new Error('Prepared Automerge set was already cloned');
                    }
                    const input: AutomergeStoragePortMutationInput = {
                        docId,
                        changedKeys: [key],
                        changeFn,
                        message: captured.message,
                        snapshotTransaction: transaction.snapshotTransaction,
                        canonicalMutation,
                    };
                    if (preparationOptions) {
                        input.preparationOptions = preparationOptions;
                    }
                    cloned = runWithAutomergeStorageMutationOwner(transaction.commitOwner, () =>
                        cloneDocForMutation.call(port, input)
                    );
                    assertCurrent();
                },
                materialize: () => {
                    assertCurrent();
                    const activeClone = cloned;
                    if (!activeClone || candidate) {
                        throw new Error('Prepared Automerge set has no unconsumed clone');
                    }
                    candidate = runWithAutomergeStorageMutationOwner(transaction.commitOwner, () =>
                        activeClone.materialize()
                    );
                    assertCurrent();
                },
                stage: () => {
                    if (!isCurrent()) {
                        return false;
                    }
                    if (!candidate) {
                        throw new Error('Prepared Automerge set has no materialized candidate');
                    }
                    if (activeAutomergeStorageTransaction !== transaction) {
                        throw new Error('Prepared Automerge set requires its captured transaction');
                    }
                    const preparedCandidate = candidate;
                    if (stageValue) {
                        stageValue(value);
                    } else {
                        adapter.set(value);
                    }
                    const pending = pendingWritesByOwner.get(transaction.commitOwner);
                    if (
                        !pending ||
                        pending.revision !== revision ||
                        JSON.stringify(pending.baseDocumentPresence) !== presenceJson ||
                        pending.baseValue !== baseValue ||
                        pending.value !== value
                    ) {
                        throw new Error('Prepared Automerge set did not stage its exact planned write');
                    }
                    pending.message = captured.message;
                    pending.prepared = {
                        candidate: preparedCandidate,
                        port,
                        matches: () =>
                            pending.revision === revision &&
                            pending.value === value &&
                            JSON.stringify(pending.value) === valueJson &&
                            pending.baseValue === baseValue &&
                            JSON.stringify(pending.baseValue) === baseJson &&
                            pending.message === captured.message &&
                            JSON.stringify(pending.baseDocumentPresence) === presenceJson,
                    };
                    staged = true;
                    return true;
                },
                discard: () => {
                    if (!staged) {
                        candidate?.discard();
                        cloned?.discard();
                    }
                    discarded = true;
                },
            };
        },

        flushPendingUnscopedWrite(): void {
            const commitOwner = unscopedCommitOwner;
            if (!commitOwner) {
                return;
            }
            const pending = pendingWritesByOwner.get(commitOwner);
            if (pending) {
                flushAutomergeStorageWriteOwner(pending.write);
            }
        },

        readOwnPendingWriteMetadata(): TWriteMetadata | null {
            // A preview keeps its own journal, confined to that preview: its writes never reach
            // the real pending journal.
            if (activeAutomergeStoragePreview) {
                return (activeAutomergeStoragePreview.metadata.get(previewIdentity) ?? null) as TWriteMetadata | null;
            }
            const owner = getCurrentAutomergeStorageMutationOwner() ?? unscopedCommitOwner;
            if (!owner) {
                return null;
            }
            return pendingWritesByOwner.get(owner)?.metadata ?? null;
        },

        readPendingWriteMetadata(): readonly TWriteMetadata[] {
            if (activeAutomergeStoragePreview) {
                const previewJournal = (activeAutomergeStoragePreview.metadata.get(previewIdentity) ??
                    null) as TWriteMetadata | null;
                return previewJournal === null ? [] : [previewJournal];
            }
            const scopedOwner = getCurrentAutomergeStorageMutationOwner();
            const visible: AdapterPendingWrite[] = [];
            for (const [owner, pending] of pendingWritesByOwner) {
                if (scopedOwner === undefined || owner === scopedOwner || owner === unscopedCommitOwner) {
                    visible.push(pending);
                }
            }
            return visible
                .toSorted((left, right) => left.revision - right.revision)
                .flatMap((pending) => (pending.metadata === null ? [] : [pending.metadata]));
        },

        registerInboundSanitizer(sanitize): void {
            inboundSanitizersBySlot.set(getInboundSanitizerKey(docId, key), {
                discardsRaw: discardsRaw ?? ((raw) => raw),
                ownsCrdtEncoding: ownsCrdtEncoding ?? (() => false),
                sanitize: (value) => sanitize(fromCrdt ? fromCrdt(value as TData) : value),
            });
        },

        registerInboundProjector(project): void {
            inboundProjector = project;
            const visiblePending = [...pendingWritesByOwner.values()].find(
                (pending) => pending.revision === cachedRevision
            );
            if (!visiblePending || committedCacheValue === null) {
                return;
            }
            const generation = projectionGeneration;
            const projectionEpoch = acceptedAuthorityEpoch;
            const guardedBaseline = guardInboundValue(
                mergePartialAuthority(cachedValue, committedCacheValue),
                'baseline'
            );
            if (
                projectionGeneration !== generation ||
                acceptedAuthorityEpoch !== projectionEpoch ||
                pendingWritesByOwner.get(visiblePending.write.commitOwner) !== visiblePending
            ) {
                return;
            }
            committedCacheValue = guardedBaseline;
        },

        get(): TData | null {
            if (activeAutomergeStoragePreview) {
                return getPreviewValue(activeAutomergeStoragePreview);
            }
            return cachedValue;
        },

        set(value: TData | null): void {
            if (activeAutomergeStoragePreview) {
                setPreviewValue(activeAutomergeStoragePreview, value, 'set');
                return;
            }
            const context = getWriteContext();
            const admittedProjectionGeneration = projectionGeneration;
            const intentBase = cachedValue;
            if (
                intentBase !== null &&
                value !== null &&
                isLocalRuntimeStateUpdate?.({ currentValue: intentBase, nextValue: value })
            ) {
                assertWriteAdmissionCurrent(context, admittedProjectionGeneration);
                projectLocalRuntimeUpdate(value, intentBase);
                projectCachedValue(value, false);
                return;
            }
            const capturedMetadata = metadataJournal.capture(intentBase, value, 'set');
            const scopedValue = prepareScopedValueAfterPredecessor(context, value, intentBase, capturedMetadata);
            assertWriteAdmissionCurrent(context, admittedProjectionGeneration);
            const existingPending = pendingWritesByOwner.get(context.commitOwner);
            const pending = existingPending ?? createPendingWrite(context, capturedMetadata);
            if (existingPending) {
                pending.metadata = metadataJournal.reduce(pending.metadata, capturedMetadata);
            }
            cachedValue = scopedValue;
            cachedRevision = ++nextRevision;
            pending.value = scopedValue;
            pending.revision = cachedRevision;
        },

        clear(): void {
            if (activeAutomergeStoragePreview) {
                setPreviewValue(activeAutomergeStoragePreview, null, 'clear');
                return;
            }
            const context = getWriteContext();
            const admittedProjectionGeneration = projectionGeneration;
            const intentBase = cachedValue;
            const capturedMetadata = metadataJournal.capture(intentBase, null, 'clear');
            const scopedValue = prepareScopedValueAfterPredecessor(context, null, intentBase, capturedMetadata);
            assertWriteAdmissionCurrent(context, admittedProjectionGeneration);
            const existingPending = pendingWritesByOwner.get(context.commitOwner);
            const pending = existingPending ?? createPendingWrite(context, capturedMetadata);
            if (existingPending) {
                pending.metadata = metadataJournal.reduce(pending.metadata, capturedMetadata);
            }
            cachedValue = scopedValue;
            cachedRevision = ++nextRevision;
            pending.value = scopedValue;
            pending.revision = cachedRevision;
        },

        /**
         * The document is a wire format shared with peers that may run different builds, and row validators here are
         * structural and version-blind — no protocol version is negotiated anywhere in the sync layer. A peer whose
         * validator still requires a field a newer build removed rejects every row that lacks it. Refusing to surface
         * those rows is right; writing the refusal back is not, because the deletion then propagates to peers that read
         * them fine.
         *
         * A sanitized value replaces the visible pending projection when one exists; otherwise it corrects the
         * committed projection baseline. It never authors shared truth. Every revision counter is deliberately left
         * where it was:
         *
         * - `lastHydratedJson` / `lastHydratedHeads` describe the document, which has not changed.
         * - `committedCacheRevision` and `committedSetRevision` mean "a commit landed and superseded older writes". No
         *   commit landed here. Advancing `committedSetRevision` in particular makes `preparePendingWrite`'s supersede
         *   guard abandon an unflushed local edit that nothing actually superseded — the store would keep showing a
         *   value the document never received.
         *
         * The visible pending write needs correcting rather than outranking. The registered projector guards document
         * authority during hydrate and committed terminal reads. `setProjected` remains the compatibility path for
         * constructor projection and adapters that cannot register that guard. Hydrate can also blend document data
         * into an in-flight write (`{ ...pendingValue, ...crdtData }`); that visible blend takes the projector verdict
         * before it can flush.
         *
         * So the pending whose value the sanitizer just examined — the visible one, which is what `get()` returned —
         * takes the verdict. That corrects an injection `hydrate` made; it does not author a write, and a pending
         * nothing rebased still carries exactly what its use case set.
         *
         * If you are adding a sanitizer, know what this relies on. It is reached only when a sanitizer returns a value
         * that is not reference-identical to its input, so a sanitizer that short-circuits on accept (`if
         * (is_exact_X(value)) { return value; }`) keeps clean hydrates off this path entirely. One that always rebuilds
         * reaches it on *every* hydrate, and this correction is deliberately blunt: it does not check whether the
         * rebase actually blended the visible pending or merely touched its revision, and it does not exempt a scoped
         * transactional write. Those distinctions do not matter while clean values never get here — give a new
         * sanitizer the accept path and keep it that way.
         */
        setProjected(value: TData | null, options?: ProjectCachedValueOptions): void {
            projectCachedValue(value, true, options);
        },

        isSupported(): boolean {
            return true;
        },

        isIsolated(): boolean {
            return activeAutomergeStoragePreview !== null;
        },

        subscribe(listener: () => void): () => void {
            deferredChangeListeners.add(listener);
            return () => {
                deferredChangeListeners.delete(listener);
            };
        },

        hydrate(options?: StorageHydrateOptions): boolean {
            if (activeAutomergeStoragePreview) {
                return false;
            }
            const port = getAutomergeStoragePort();
            const generation = projectionGeneration;
            const projectionEpoch = acceptedAuthorityEpoch;
            const isCurrentProjection = (): boolean =>
                projectionGeneration === generation && acceptedAuthorityEpoch === projectionEpoch;
            const doc = port?.getDoc(docId);
            if (!doc || !isCurrentProjection()) {
                return false;
            }

            hasObservedDocumentAuthority = true;

            const heads = port?.getDocHeads?.(docId);
            if (!isCurrentProjection()) {
                return false;
            }
            const headsKey = heads ? heads.join(',') : null;
            if (headsKey !== null && headsKey === lastHydratedHeads) {
                return false;
            }

            const incomingValues = readRawDocumentValues(doc);
            if (!isCurrentProjection()) {
                return false;
            }
            if (incomingValues) {
                // §119.1 — single strip pass via one JSON round-trip (the
                // Automerge proxy deref + undefined strip are unavoidable).
                // §119.2 — compare incoming against cached incoming rather
                // than re-stringifying cachedValue; 2 JSON ops per hydrate
                // instead of 3–4.
                const incomingJson = JSON.stringify(incomingValues);
                const visiblePending = [...pendingWritesByOwner.values()].find(
                    (pending) => pending.revision === cachedRevision
                );
                if (
                    incomingJson === lastHydratedJson &&
                    !(rebasePendingOnDocumentChange && rebasePending && visiblePending)
                ) {
                    return false;
                }
                const rawValues = JSON.parse(incomingJson) as unknown[];
                const crdtData = decodeClonedValues(rawValues);
                if (crdtData === undefined || !isCurrentProjection()) {
                    return false;
                }

                const localSeed = cachedValue;
                if (visiblePending) {
                    const acceptedBaseline = keepLocalRuntimeState(
                        guardInboundValue(mergePartialAuthority(localSeed, crdtData), 'baseline'),
                        localSeed,
                        options
                    );
                    if (
                        !isCurrentProjection() ||
                        pendingWritesByOwner.get(visiblePending.write.commitOwner) !== visiblePending ||
                        visiblePending.revision !== cachedRevision
                    ) {
                        return false;
                    }
                    const authorityRevision = ++nextRevision;
                    committedCacheValue = acceptedBaseline;
                    committedAuthorityDocument = doc;
                    committedCacheIsDeferred = false;
                    committedCacheRevision = authorityRevision;
                    committedSetRevision = committedCacheRevision;
                    absencePresentation = 'default';
                    acceptedAuthorityEpoch += 1;

                    const visibleProjectionEpoch = acceptedAuthorityEpoch;
                    const isCurrentVisibleProjection = (): boolean =>
                        projectionGeneration === generation && acceptedAuthorityEpoch === visibleProjectionEpoch;
                    let rebasedValue = visiblePending.value;
                    const trustedBaseValue = visiblePending.flushBaseUnknown ? null : visiblePending.baseValue;
                    let fieldRebase: FieldRebaseSides | null = null;
                    if (rebasePending) {
                        rebasedValue = rebasePending({
                            baseValue: visiblePending.baseValue,
                            pendingValue: visiblePending.value,
                            hydratedValue: crdtData,
                            document: doc,
                            metadata:
                                visiblePending.metadata === null
                                    ? null
                                    : metadataJournal.freeze(visiblePending.metadata),
                            flushBaseUnknown: visiblePending.flushBaseUnknown,
                            baseDocumentPresence: visiblePending.baseDocumentPresence,
                        });
                    } else if (
                        visiblePending.value !== null &&
                        typeof visiblePending.value === 'object' &&
                        typeof crdtData === 'object' &&
                        crdtData !== null
                    ) {
                        fieldRebase = {
                            toDurable: toCrdt ?? ((value) => value),
                            pendingValue: visiblePending.value,
                            authorityValue: crdtData,
                        };
                        // A flush it cannot replay, or a replay the store guard rejects,
                        // keeps the field rebase of a toCrdt slot or else the guarded write.
                        const projectedValue = projectPendingFlush({
                            ...fieldRebase,
                            key,
                            baseValue: trustedBaseValue,
                            replayable: !mutateCrdt && !mutateCrdtWithMetadata && rawValues.length === 1,
                            identityByField: crdtEntityIdentity,
                            documentPresence: visiblePending.baseDocumentPresence,
                        });
                        if (guardMergeUnchanged(fieldRebase.toDurable, projectedValue) !== null) {
                            rebasedValue = projectedValue;
                        } else if (toCrdt) {
                            rebasedValue = rebasePendingOverAuthority({ ...fieldRebase, trustedBaseValue });
                        } else {
                            fieldRebase = null;
                        }
                    }
                    if (!isCurrentVisibleProjection()) {
                        return false;
                    }
                    if (
                        pendingWritesByOwner.get(visiblePending.write.commitOwner) !== visiblePending ||
                        visiblePending.revision !== cachedRevision
                    ) {
                        recomputeCachedValue();
                        lastHydratedJson = incomingJson;
                        lastHydratedHeads = headsKey;
                        return true;
                    }
                    const acceptedVisible = keepLocalRuntimeState(
                        fieldRebase
                            ? guardFieldRebase(fieldRebase, rebasedValue)
                            : guardInboundValue(rebasedValue, 'visible'),
                        visiblePending.value,
                        options
                    );
                    if (!isCurrentVisibleProjection()) {
                        return false;
                    }
                    if (
                        pendingWritesByOwner.get(visiblePending.write.commitOwner) !== visiblePending ||
                        visiblePending.revision !== cachedRevision
                    ) {
                        recomputeCachedValue();
                        lastHydratedJson = incomingJson;
                        lastHydratedHeads = headsKey;
                        return true;
                    }
                    if (rebasePending || fieldRebase) {
                        // Three-way base-advance (issue #3183): only the same
                        // visible pending that survived both projector guards
                        // may absorb the hydrated truth this rebase consumed.
                        // Re-anchoring at the hydrated value keeps the next
                        // pending delta purely local without granting a stale
                        // callback authority over a replacement pending. The
                        // field rebase needs it too: against the old base the
                        // flush would restate every field the document changed
                        // as if this writer had.
                        visiblePending.baseValue = crdtData;
                        visiblePending.baseDocumentPresence = captureBaseDocumentPresence();
                        visiblePending.flushBaseUnknown = false;
                    }
                    cachedValue = acceptedVisible;
                    cachedRevision = ++nextRevision;
                    visiblePending.value = acceptedVisible;
                    visiblePending.revision = cachedRevision;
                } else {
                    const acceptedValue = keepLocalRuntimeState(
                        guardInboundValue(mergePartialAuthority(localSeed, crdtData), 'visible'),
                        localSeed,
                        options
                    );
                    if (!isCurrentProjection()) {
                        return false;
                    }
                    const authorityRevision = ++nextRevision;
                    cachedValue = acceptedValue;
                    committedCacheValue = acceptedValue;
                    committedAuthorityDocument = doc;
                    committedCacheIsDeferred = false;
                    committedCacheRevision = authorityRevision;
                    committedSetRevision = committedCacheRevision;
                    recomputeCachedValue();
                    absencePresentation = 'default';
                    acceptedAuthorityEpoch += 1;
                }
                lastHydratedJson = incomingJson;
                lastHydratedHeads = headsKey;
                return true;
            }

            // Audit CC-2 — the slot is absent from the document. A projection
            // is a pure reader: it supplies the store's default, it never
            // writes the stale cache back into truth. Writing here made the
            // projection a second writer, recursed into itself through the
            // projection bridge, and bled the previous project's cache into a
            // fresh document.
            if (cachedValue !== null && hydrateMissing) {
                const missingValue = keepLocalRuntimeState(
                    guardInboundValue(toDocSafe(hydrateMissing()), 'visible'),
                    cachedValue,
                    options
                );
                if (!isCurrentProjection()) {
                    return false;
                }
                if (JSON.stringify(cachedValue) === JSON.stringify(missingValue)) {
                    lastHydratedHeads = null;
                    return false;
                }
                cachedValue = missingValue;
                committedCacheValue = missingValue;
                committedAuthorityDocument = doc;
                committedCacheIsDeferred = false;
                committedCacheRevision = ++nextRevision;
                committedSetRevision = committedCacheRevision;
                cachedRevision = committedCacheRevision;
                absencePresentation = missingValue === null ? 'null' : 'default';
                lastHydratedJson = null;
                lastHydratedHeads = null;
                acceptedAuthorityEpoch += 1;
                return true;
            }

            if (isCurrentProjection()) {
                lastHydratedHeads = null;
            }
            return false;
        },
    };

    automergeStorageProjections.add({ docId, resetProjection });
    if (options?.decoderState) {
        decoderStateSwaps.add(createDecoderStateSwap(options.decoderState));
    }

    return adapter;
};
