import type { PreparedStorageSet, AutomergeStoragePreparationOptions } from './automergeStorageProtocolTypes';
import type { AutomergeStorageWriteMetadataHooks } from './automergeStorageWriteMetadata';
import type { PendingViewProjector } from './projectAutomergeStorageView';
import type { CrdtEntityIdentityByField } from './reconcileCrdtSlot';
import type { MetadataMutation } from './runMetadataMutation';
import type { AutomergeStorageRebasePendingInput, StorageAdapter } from './types';

export type AutomergeStoragePreview = {
    getDocument(docId: string): Readonly<Record<string, unknown>> | undefined;
    release(): void;
    scope<Result>(callback: () => Result): Result;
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

export type AutomergeStorageOptions<TData, TWriteMetadata = never> = {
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
    /** Read raw concurrent CRDT values for a slot (e.g. when conflicts live nested under sub-keys). */
    readRawCrdtValues?: (document: Readonly<Record<string, unknown>>, key: string) => readonly unknown[] | undefined;
    /**
     * Mutate a CRDT slot in place so domain entities retain causal identity.
     * Overrides the default in-place reconciliation entirely; a store supplies
     * one only when its slot carries a schema the generic reconciler cannot
     * read, such as an explicit tombstone encoding.
     */
    mutateCrdt?: (input: {
        doc: Record<string, unknown>;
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
        readonly doc: Readonly<Record<string, unknown>>;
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
        input: AutomergeStorageRebasePendingInput<TData, TWriteMetadata, Readonly<Record<string, unknown>>>
    ) => TData | null;
    /** Re-evaluate a pending journal when document heads change but this slot does not. */
    rebasePendingOnDocumentChange?: true;
    /** Opt in to immutable owner-local metadata captured at each actual set or clear. */
    writeMetadata?: AutomergeStorageWriteMetadataHooks<TData, TWriteMetadata>;
    pendingView?: PendingViewProjector<TData, TWriteMetadata>;
    /** Restore local fields, or only their explicit changes when previousLocalValue is supplied. */
    projectCommittedLocalState?: (input: {
        authorityValue: TData;
        localValue: TData;
        previousLocalValue?: TData;
    }) => TData;
    reprojectCommittedOnAbort?: boolean;
    /** Classify a same-authority update whose changes belong only to the adapter's local read projection. */
    isLocalRuntimeStateUpdate?: (input: { currentValue: TData; nextValue: TData }) => boolean;
    /** Keep declared local fields when a pending owner settles and the visible authority is recomputed. */
    preserveLocalRuntimeStateOnRecompute?: true;
    /** Project explicit local runtime updates across committed and pending owners. */
    projectLocalRuntimeUpdatesAcrossOwners?: true;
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

export type { AutomergeStoragePreparationOptions };
