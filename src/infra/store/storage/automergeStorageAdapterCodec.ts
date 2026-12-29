import { change, getConflicts, type Doc } from '@automerge/automerge';

import type { AutomergeStorageAdapterState } from './automergeStorageAdapterState';
import type { AutomergeStoragePreviewContext } from './automergeStoragePreview';
import { clonePreviewValue, getActiveAutomergeStoragePreview } from './automergeStoragePreview';
import { captureCrdtSlotPresence } from './captureCrdtSlotPresence';
import type {
    AutomergeStorageMutationInput,
    AutomergeStorageMutableDoc,
    AutomergeStoragePort,
    AutomergeStorageReadableDoc,
    ClaimedAutomergeStorageWrite,
} from './automergeStorageProtocolTypes';
import { getAutomergeStoragePort } from './automergeStorageRuntime';
import { detachAutomergeJsonValue } from './automergeStorageJsonValue';
import type { AutomergeStorageOptions } from './automergeStorageTypes';
import { canonicalProjectionKey } from './projectionPreservesRawValue';
import { reconcileCrdtSlot, type CrdtSlotPresence } from './reconcileCrdtSlot';
import { runMetadataMutation, type MetadataMutation } from './runMetadataMutation';
import type { StorageHydrateOptions } from './types';

export type AutomergeStorageSlotCodecDeps<TData, TWriteMetadata> = {
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    options: AutomergeStorageOptions<TData, TWriteMetadata> | undefined;
};

export type AutomergeStorageSlotMutationInput<TData, TWriteMetadata> = {
    value: TData | null;
    baseValue: TData | null;
    message?: string;
    snapshotTransaction?: object;
    execution?: ClaimedAutomergeStorageWrite;
    metadata?: TWriteMetadata | null;
    baseDocumentPresence?: CrdtSlotPresence;
    baseDocumentHeads?: readonly string[] | null;
    flushBaseUnknown?: boolean;
};

/**
 * How one adapter slot maps between its store value and the CRDT document:
 * raw/conflict reads, decoding, narrowing, and the mutation a set/clear
 * produces (custom or metadata mutation, identity reconcile, same-heads fast
 * path). It owns no revisions, pending records or authority state.
 */
export class AutomergeStorageSlotCodec<TData, TWriteMetadata> {
    private state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    private options: AutomergeStorageOptions<TData, TWriteMetadata> | undefined;

    constructor(deps: AutomergeStorageSlotCodecDeps<TData, TWriteMetadata>) {
        this.state = deps.state;
        this.options = deps.options;
    }

    captureBaseDocumentPresence(): CrdtSlotPresence | undefined {
        return captureCrdtSlotPresence(
            getAutomergeStoragePort()?.getDoc(this.state.docId),
            this.state.key,
            this.state.toDocSafe
        );
    }

    captureDocHeadsSnapshot(): readonly string[] | null {
        return this.state.sameHeads.captureHeads(() => getAutomergeStoragePort()?.getDocHeads?.(this.state.docId));
    }

    narrowToCrdt(candidate: TData | null): Partial<TData> | null {
        return candidate !== null && this.options?.toCrdt ? this.options.toCrdt(candidate) : candidate;
    }

    guardInboundValue(value: TData | null, purpose: 'baseline' | 'visible'): TData | null {
        if (!this.state.inboundProjector) {
            return value;
        }
        return this.state.inboundProjector({ value, purpose });
    }

    sameDurableValue(left: unknown, right: unknown): boolean {
        const isScalar = (value: unknown): boolean => typeof value !== 'object' || value === null;
        if (isScalar(left) || isScalar(right)) {
            return Object.is(left, right);
        }
        return canonicalProjectionKey(left) === canonicalProjectionKey(right);
    }

    mergePartialAuthority(localValue: TData | null, authorityValue: TData): TData {
        if (
            this.options?.toCrdt &&
            localValue !== null &&
            typeof localValue === 'object' &&
            typeof authorityValue === 'object'
        ) {
            return { ...localValue, ...authorityValue };
        }
        return authorityValue;
    }

    projectCommitLocalState(authorityValue: TData | null, localValue: TData | null): TData | null {
        if (!this.options?.projectCommittedLocalState || authorityValue === null || localValue === null) {
            return authorityValue;
        }
        return this.options.projectCommittedLocalState({ authorityValue, localValue });
    }

    keepLocalRuntimeState(
        authorityValue: TData | null,
        localValue: TData | null,
        options: StorageHydrateOptions | undefined
    ): TData | null {
        if (!options?.keepLocalRuntimeState || !this.options?.projectCommittedLocalState) {
            return authorityValue;
        }
        if (authorityValue === null || localValue === null) {
            return authorityValue;
        }
        return this.options.projectCommittedLocalState({ authorityValue, localValue });
    }

    readRawDocumentValues(document: AutomergeStorageReadableDoc): readonly unknown[] | undefined {
        if (this.options?.readRawCrdtValues) {
            return this.options.readRawCrdtValues(document, this.state.key);
        }
        const rawValue = document[this.state.key];
        if (rawValue === undefined) {
            return undefined;
        }
        let incomingValues: readonly unknown[] = [rawValue];
        if (this.options?.resolveConflicts || this.options?.resolveCrdtConflicts) {
            const conflicts = getConflicts(document as Doc<AutomergeStorageReadableDoc>, this.state.key);
            if (conflicts) {
                incomingValues = Object.entries(conflicts)
                    .sort(([leftActor], [rightActor]) => leftActor.localeCompare(rightActor))
                    .map(([, conflictValue]) => conflictValue);
            }
        }
        return incomingValues;
    }

    decodeClonedValues(rawValues: readonly unknown[]): TData | undefined {
        const fromCrdt = this.options?.fromCrdt;
        const normalizedValues = fromCrdt ? rawValues.map((raw) => fromCrdt(raw as TData)) : (rawValues as TData[]);
        const firstValue = normalizedValues[0];
        if (firstValue === undefined) {
            return undefined;
        }
        if (this.options?.resolveCrdtConflicts && rawValues.length > 1) {
            return this.options.resolveCrdtConflicts(rawValues);
        }
        if (this.options?.resolveConflicts && normalizedValues.length > 1) {
            return this.options.resolveConflicts(normalizedValues);
        }
        return firstValue;
    }

    decodeDocumentValue(document: AutomergeStorageReadableDoc): TData | undefined {
        const incomingValues = this.readRawDocumentValues(document);
        if (!incomingValues) {
            return undefined;
        }
        return this.decodeClonedValues(detachAutomergeJsonValue(incomingValues));
    }

    private reconcileSlot(
        doc: AutomergeStorageMutableDoc,
        baseValue: unknown,
        value: unknown,
        documentPresence?: CrdtSlotPresence
    ): void {
        reconcileCrdtSlot({
            doc,
            key: this.state.key,
            baseValue,
            value: this.state.toDocSafe(value),
            identityByField: this.options?.crdtEntityIdentity,
            documentPresence,
            trustedJsonDesiredAndPresence: documentPresence !== undefined,
        });
    }

    private runMetadataSlotMutation(args: {
        handler: MetadataMutation<TData, TWriteMetadata>;
        doc: AutomergeStorageMutableDoc;
        crdtValue: Partial<TData> | null;
        crdtBaseValue: Partial<TData> | null;
        metadata: TWriteMetadata | null;
        baseDocumentPresence?: CrdtSlotPresence;
    }): void {
        runMetadataMutation(
            args.handler,
            () => this.decodeDocumentValue(args.doc) ?? null,
            () => ({
                doc: args.doc,
                key: this.state.key,
                baseValue: args.crdtBaseValue,
                value: args.crdtValue === null ? null : this.state.toDocSafe(args.crdtValue as TData),
                metadata: args.metadata,
                reconcile: (nextValue, nextBaseValue) => {
                    const nextCrdtValue = this.narrowToCrdt(nextValue);
                    if (nextCrdtValue === null) {
                        delete args.doc[this.state.key];
                        return;
                    }
                    this.reconcileSlot(args.doc, nextBaseValue, nextCrdtValue, args.baseDocumentPresence);
                },
            })
        );
    }

    createMutation(
        input: AutomergeStorageSlotMutationInput<TData, TWriteMetadata>
    ): AutomergeStorageMutationInput | null {
        const state = this.state;
        const port = getAutomergeStoragePort();
        if (!port || !port.hasDoc(state.docId)) {
            return null;
        }
        const {
            value,
            baseValue,
            message,
            snapshotTransaction,
            execution,
            metadata = null,
            baseDocumentPresence,
            baseDocumentHeads = null,
            flushBaseUnknown = false,
        } = input;
        const crdtValue = this.narrowToCrdt(value);
        // The base is narrowed the same way the value is, so the two describe
        // the same fields and a deletion can be told from a field this writer
        // never carried.
        const crdtBaseValue = this.narrowToCrdt(baseValue);

        return {
            docId: state.docId,
            key: state.key,
            changeFn: this.createSlotChangeFn({
                port,
                value,
                baseValue,
                crdtValue,
                crdtBaseValue,
                execution,
                metadata,
                baseDocumentPresence,
                baseDocumentHeads,
                flushBaseUnknown,
            }),
            message,
            snapshotTransaction,
            didApply: () => {
                if (execution && !execution.isCurrent()) {
                    throw new Error('Automerge storage execution was invalidated during publication');
                }
                state.absencePresentation = value === null ? 'null' : 'default';
            },
            isCurrent: execution?.isCurrent,
        };
    }

    private createSlotChangeFn(input: {
        port: AutomergeStoragePort;
        value: TData | null;
        baseValue: TData | null;
        crdtValue: Partial<TData> | null;
        crdtBaseValue: Partial<TData> | null;
        execution: ClaimedAutomergeStorageWrite | undefined;
        metadata: TWriteMetadata | null;
        baseDocumentPresence: CrdtSlotPresence | undefined;
        baseDocumentHeads: readonly string[] | null;
        flushBaseUnknown: boolean;
    }): (doc: AutomergeStorageMutableDoc) => void {
        const state = this.state;
        const options = this.options;
        return (doc) => {
            options?.validateBeforeMutation?.({ doc, key: state.key, metadata: input.metadata });
            if (options?.mutateCrdtWithMetadata) {
                const args = {
                    handler: options.mutateCrdtWithMetadata,
                    doc,
                    crdtValue: input.crdtValue,
                    crdtBaseValue: input.crdtBaseValue,
                    metadata: input.metadata,
                };
                this.runMetadataSlotMutation({ ...args, baseDocumentPresence: input.baseDocumentPresence });
                return;
            }
            if (input.crdtValue === null) {
                delete doc[state.key];
                return;
            }
            if (options?.mutateCrdt) {
                options.mutateCrdt({
                    doc,
                    key: state.key,
                    baseValue: input.crdtBaseValue,
                    value: state.toDocSafe(input.crdtValue as TData),
                });
                return;
            }
            if (
                input.execution &&
                state.sameHeads.canReconcile({
                    inPreview: getActiveAutomergeStoragePreview() !== null,
                    scoped: input.execution.scoped,
                    hasObservedDocumentAuthority: state.hasObservedDocumentAuthority,
                    committedCacheIsDeferred: state.committedCacheIsDeferred,
                    committedSlotPresent: state.committedSlotPresent,
                    flushBaseUnknown: input.flushBaseUnknown,
                    key: state.key,
                    doc,
                    value: input.value,
                    baseValue: input.baseValue,
                    baseMatchesCommitted: input.baseValue === state.committedCacheValue,
                    baseDocumentHeads: input.baseDocumentHeads,
                    currentHeads: input.port.getDocHeads?.(state.docId),
                })
            ) {
                input.execution.markSameHeadsCommit?.();
                return;
            }
            this.reconcileSlot(doc, input.crdtBaseValue, input.crdtValue, input.baseDocumentPresence);
        };
    }

    private foldPreviewWriteMetadata(context: AutomergeStoragePreviewContext, captured: TWriteMetadata | null): void {
        if (captured === null || !this.options?.writeMetadata) {
            return;
        }
        const current = (context.metadata.get(this.state.previewIdentity) ?? null) as TWriteMetadata | null;
        context.metadata.set(this.state.previewIdentity, this.state.metadataJournal.reduce(current, captured));
    }

    getPreviewValue(context: AutomergeStoragePreviewContext): TData | null {
        const state = this.state;
        if (!context.values.has(state.previewIdentity)) {
            // Some domain decoders intentionally preserve ephemeral local fields by
            // reading their owning store. Seed that recursive read with the live
            // projection while the declared-head CRDT value is being decoded.
            context.values.set(state.previewIdentity, state.cachedValue);
            const document = context.documents.get(state.docId);
            let rawValues: readonly unknown[] | undefined;
            if (document) {
                rawValues = this.readRawDocumentValues(document);
            }
            let initialValue: TData | null = null;
            if (rawValues !== undefined) {
                const clonedValues = clonePreviewValue(rawValues);
                const decoded = this.decodeClonedValues(clonedValues);
                if (decoded !== undefined) {
                    initialValue = decoded;
                }
            } else if (this.options?.hydrateMissing) {
                initialValue = clonePreviewValue(this.options.hydrateMissing());
            }
            context.values.set(state.previewIdentity, initialValue);
        }
        return context.values.get(state.previewIdentity) as TData | null;
    }

    setPreviewValue(context: AutomergeStoragePreviewContext, value: TData | null, operation: 'set' | 'clear'): void {
        const state = this.state;
        const document = context.documents.get(state.docId);
        const previewBase = this.getPreviewValue(context);
        const capturedMetadata = state.metadataJournal.capture(previewBase, value, operation);
        const mutation = this.createMutation({ value, baseValue: previewBase, metadata: capturedMetadata });
        if (!document || !mutation) {
            throw new Error(`Automerge storage preview document is unavailable: ${state.docId}`);
        }
        context.documents.set(
            state.docId,
            change(document, (draft) => {
                mutation.changeFn(draft);
            })
        );
        context.values.set(state.previewIdentity, clonePreviewValue(value));
        this.foldPreviewWriteMetadata(context, capturedMetadata);
    }
}
