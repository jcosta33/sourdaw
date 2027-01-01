import {
    applyCanonicalStorageSlotMutation,
    type CanonicalStorageSlotMutation,
} from './applyCanonicalStorageSlotMutation';
import { createAutomergeStorageChangeFn } from './automergeStorageCommitChange';
import { getActiveAutomergeStoragePreview } from './automergeStoragePreview';
import {
    type ActiveAutomergeStorageTransaction,
    type AutomergeStorageMutationInput,
    type AutomergeStorageMutableDoc,
    type AutomergeStoragePort,
    type AutomergeStoragePortMutationInput,
    type AutomergeStorageReadableDoc,
    type PreparedStorageCandidate,
    type PreparedStorageClone,
    type PreparedStorageSet,
} from './automergeStorageProtocolTypes';
import {
    assertAutomergeStorageTransactionOpen,
    getActiveAutomergeStorageTransaction,
    getAutomergeStoragePort,
    getAutomergeStoragePreparationScope,
    runWithAutomergeStorageMutationOwner,
} from './automergeStorageRuntime';

import type { AutomergeStorageSlotCodec } from './automergeStorageAdapterCodec';
import type { AutomergeStorageAdapterState } from './automergeStorageAdapterState';
import type { AutomergeStorageAdapterWrites } from './automergeStorageAdapterWrites';
import type { AutomergeStoragePreparationOptions } from './automergeStorageTypes';
import type { CrdtSlotPresence } from './reconcileCrdtSlot';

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
    if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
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

export type AutomergeStoragePreparedSetDeps<TData, TWriteMetadata> = {
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    writes: AutomergeStorageAdapterWrites<TData, TWriteMetadata>;
};

type PreparedSetPlanBase<TData, TWriteMetadata> = {
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    port: AutomergeStoragePort;
    transaction: ActiveAutomergeStorageTransaction;
    originalDoc: AutomergeStorageReadableDoc;
    value: TData;
    valueJson: string;
    baseValue: TData | null;
    baseJson: string;
    presence: CrdtSlotPresence | undefined;
    presenceJson: string;
    revision: number;
    previousCachedRevision: number;
    generation: number;
    epoch: number;
    message: string | undefined;
    preparationOptions: AutomergeStoragePreparationOptions | undefined;
    stageValue: ((value: TData) => void) | undefined;
    cloned: PreparedStorageClone | undefined;
    candidate: PreparedStorageCandidate | undefined;
    discarded: boolean;
    staged: boolean;
};

type PreparedSetPlan<TData, TWriteMetadata> = PreparedSetPlanBase<TData, TWriteMetadata> & {
    canonicalMutation: CanonicalStorageSlotMutation | undefined;
    changeFn: (draft: AutomergeStorageMutableDoc) => void;
};

/**
 * The prepared-set lifecycle for one adapter: clone a transaction's candidate,
 * materialize it through the port, stage the exact planned write, and discard
 * it when the transaction refuses or supersedes the candidate. It reuses the
 * codec's mutation and the pending-write owner's admission; it owns only the
 * prepared candidate's own lifecycle.
 */
export class AutomergeStorageAdapterPreparedSet<TData, TWriteMetadata> {
    private state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    private codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    private writes: AutomergeStorageAdapterWrites<TData, TWriteMetadata>;

    constructor(deps: AutomergeStoragePreparedSetDeps<TData, TWriteMetadata>) {
        this.state = deps.state;
        this.codec = deps.codec;
        this.writes = deps.writes;
    }

    prepareSet(
        scope: object | undefined,
        requestedValue: TData,
        stageValue?: (value: TData) => void,
        preparationOptions?: AutomergeStoragePreparationOptions
    ): PreparedStorageSet | undefined {
        const selection = this.selectPreparation(scope);
        if (!selection) {
            return undefined;
        }
        const { captured, port } = selection;
        const state = this.state;
        assertAutomergeStorageTransactionOpen(captured.transaction);
        const transaction = captured.transaction;
        const originalDoc = port.getDoc(state.docId);
        if (!originalDoc) {
            return undefined;
        }
        const value = state.toDocSafe(requestedValue);
        const valueJson = JSON.stringify(value);
        const baseValue = state.cachedValue;
        const baseJson = JSON.stringify(baseValue);
        const presence = this.codec.captureBaseDocumentPresence();
        const presenceJson = JSON.stringify(presence);
        const revision = state.nextRevision + 1;
        const previousCachedRevision = state.cachedRevision;
        const generation = state.projectionGeneration;
        const epoch = state.acceptedAuthorityEpoch;
        const plan: PreparedSetPlanBase<TData, TWriteMetadata> = {
            state,
            port,
            transaction,
            originalDoc,
            value,
            valueJson,
            baseValue,
            baseJson,
            presence,
            presenceJson,
            revision,
            previousCachedRevision,
            generation,
            epoch,
            message: captured.message,
            preparationOptions,
            stageValue,
            cloned: undefined,
            candidate: undefined,
            discarded: false,
            staged: false,
        };
        const mutation = this.codec.createMutation({
            value,
            baseValue,
            message: captured.message,
            snapshotTransaction: transaction.snapshotTransaction,
            metadata: null,
            baseDocumentPresence: presence,
        });
        if (!this.isPreparedPlanCurrent(plan)) {
            throw new Error('Prepared Automerge set changed while planning its mutation');
        }
        if (!mutation) {
            return undefined;
        }
        const prepared = this.createPreparedChangeFn(plan, mutation);
        if (!prepared) {
            return undefined;
        }
        return this.buildPreparedSet({ ...plan, ...prepared });
    }

    private createPreparedChangeFn(
        plan: PreparedSetPlanBase<TData, TWriteMetadata>,
        mutation: AutomergeStorageMutationInput
    ): Pick<PreparedSetPlan<TData, TWriteMetadata>, 'canonicalMutation' | 'changeFn'> | undefined {
        const options = plan.state.options;
        let canonicalMutation: CanonicalStorageSlotMutation | undefined;
        if (
            !options?.crdtEntityIdentity &&
            isCanonicalJsonValue(plan.baseValue) &&
            (plan.message === undefined || typeof plan.message === 'string')
        ) {
            canonicalMutation = {
                kind: 'canonical-json-slot-v1',
                key: plan.state.key,
                baseValue: plan.baseValue,
                value: plan.value,
                documentPresence: plan.presence,
            };
        }
        if (plan.preparationOptions && !canonicalMutation) {
            return undefined;
        }
        let changeFn: (draft: AutomergeStorageMutableDoc) => void;
        if (canonicalMutation) {
            changeFn = (draft) => applyCanonicalStorageSlotMutation(draft, canonicalMutation);
        } else {
            changeFn = createAutomergeStorageChangeFn({
                mutations: [mutation],
                validatesMaterialized: true,
                finishApplication: () => undefined,
            });
        }
        return { canonicalMutation, changeFn };
    }

    private selectPreparation(
        scope: object | undefined
    ):
        | { captured: NonNullable<ReturnType<typeof getAutomergeStoragePreparationScope>>; port: AutomergeStoragePort }
        | undefined {
        const state = this.state;
        const options = state.options;
        const captured = scope ? getAutomergeStoragePreparationScope(scope) : undefined;
        const port = getAutomergeStoragePort();
        if (!captured || !port?.cloneDocForMutation || !port.mutateDocValidated) {
            return undefined;
        }
        if (options) {
            const unsupportedOptions = [
                options.writeMetadata,
                options.resolveConflicts,
                options.resolveCrdtConflicts,
                options.readRawCrdtValues,
                options.rebasePending,
                options.isLocalRuntimeStateUpdate,
                options.projectCommittedLocalState,
                options.preserveLocalRuntimeStateOnRecompute,
                options.mutateCrdtWithMetadata,
                options.mutateCrdt,
                options.toCrdt,
                options.fromCrdt,
            ];
            if (unsupportedOptions.some(Boolean)) {
                return undefined;
            }
        }
        if (state.committedCacheIsDeferred || state.pendingWritesByOwner.size > 0) {
            return undefined;
        }
        if (getActiveAutomergeStoragePreview() !== null) {
            return undefined;
        }
        if (captured.transaction.publicationMetadata.has(state.docId)) {
            return undefined;
        }
        return { captured, port };
    }

    private isPreparedPlanCurrent(plan: PreparedSetPlanBase<TData, TWriteMetadata>): boolean {
        if (this.isPreparedPlanReplaced(plan)) {
            return false;
        }
        if (!this.isPreparedBaselineCurrent(plan)) {
            return false;
        }
        return this.isPreparedCandidateCurrent(plan);
    }

    private isPreparedPlanReplaced(plan: PreparedSetPlanBase<TData, TWriteMetadata>): boolean {
        const state = plan.state;
        if (plan.discarded || plan.staged) {
            return true;
        }
        if (plan.transaction.lifecycle !== 'open') {
            return true;
        }
        if (getAutomergeStoragePort() !== plan.port) {
            return true;
        }
        if (plan.port.getDoc(state.docId) !== plan.originalDoc) {
            return true;
        }
        return plan.transaction.publicationMetadata.has(state.docId);
    }

    private isPreparedBaselineCurrent(plan: PreparedSetPlanBase<TData, TWriteMetadata>): boolean {
        const state = plan.state;
        if (state.projectionGeneration !== plan.generation) {
            return false;
        }
        if (state.acceptedAuthorityEpoch !== plan.epoch) {
            return false;
        }
        if (state.cachedRevision !== plan.previousCachedRevision) {
            return false;
        }
        if (state.nextRevision + 1 !== plan.revision) {
            return false;
        }
        if (state.cachedValue !== plan.baseValue) {
            return false;
        }
        if (JSON.stringify(plan.baseValue) !== plan.baseJson) {
            return false;
        }
        return state.pendingWritesByOwner.size === 0;
    }

    private isPreparedCandidateCurrent(plan: PreparedSetPlanBase<TData, TWriteMetadata>): boolean {
        if (plan.candidate) {
            return plan.candidate.isCurrent();
        }
        if (plan.cloned) {
            return plan.cloned.isCurrent();
        }
        return true;
    }

    private assertPreparedPlanCurrent(plan: PreparedSetPlanBase<TData, TWriteMetadata>): void {
        if (!this.isPreparedPlanCurrent(plan)) {
            throw new Error('Prepared Automerge set changed during preparation');
        }
    }

    private clonePreparedDocument(plan: PreparedSetPlan<TData, TWriteMetadata>): void {
        this.assertPreparedPlanCurrent(plan);
        if (plan.cloned || plan.candidate) {
            throw new Error('Prepared Automerge set was already cloned');
        }
        const input: AutomergeStoragePortMutationInput = {
            docId: plan.state.docId,
            changedKeys: [plan.state.key],
            changeFn: plan.changeFn,
            message: plan.message,
            snapshotTransaction: plan.transaction.snapshotTransaction,
            canonicalMutation: plan.canonicalMutation,
        };
        if (plan.preparationOptions) {
            input.preparationOptions = plan.preparationOptions;
        }
        plan.cloned = runWithAutomergeStorageMutationOwner(plan.transaction.commitOwner, () =>
            plan.port.cloneDocForMutation?.(input)
        );
        this.assertPreparedPlanCurrent(plan);
    }

    private materializePreparedCandidate(plan: PreparedSetPlan<TData, TWriteMetadata>): void {
        this.assertPreparedPlanCurrent(plan);
        const activeClone = plan.cloned;
        if (!activeClone || plan.candidate) {
            throw new Error('Prepared Automerge set has no unconsumed clone');
        }
        plan.candidate = runWithAutomergeStorageMutationOwner(plan.transaction.commitOwner, () =>
            activeClone.materialize()
        );
        this.assertPreparedPlanCurrent(plan);
    }

    private stagePreparedCandidate(plan: PreparedSetPlan<TData, TWriteMetadata>): boolean {
        if (!this.isPreparedPlanCurrent(plan)) {
            return false;
        }
        if (!plan.candidate) {
            throw new Error('Prepared Automerge set has no materialized candidate');
        }
        if (getActiveAutomergeStorageTransaction() !== plan.transaction) {
            throw new Error('Prepared Automerge set requires its captured transaction');
        }
        const preparedCandidate = plan.candidate;
        if (plan.stageValue) {
            plan.stageValue(plan.value);
        } else {
            this.writes.stageAdapterWrite(plan.value, 'set');
        }
        const pending = plan.state.pendingWritesByOwner.get(plan.transaction.commitOwner);
        if (
            !pending ||
            pending.revision !== plan.revision ||
            JSON.stringify(pending.baseDocumentPresence) !== plan.presenceJson ||
            pending.baseValue !== plan.baseValue ||
            pending.value !== plan.value
        ) {
            throw new Error('Prepared Automerge set did not stage its exact planned write');
        }
        pending.message = plan.message;
        pending.prepared = {
            candidate: preparedCandidate,
            port: plan.port,
            matches: () =>
                pending.revision === plan.revision &&
                pending.value === plan.value &&
                JSON.stringify(pending.value) === plan.valueJson &&
                pending.baseValue === plan.baseValue &&
                JSON.stringify(pending.baseValue) === plan.baseJson &&
                pending.message === plan.message &&
                JSON.stringify(pending.baseDocumentPresence) === plan.presenceJson,
        };
        plan.staged = true;
        return true;
    }

    private discardPreparedCandidate(plan: PreparedSetPlan<TData, TWriteMetadata>): void {
        if (!plan.staged) {
            plan.candidate?.discard();
            plan.cloned?.discard();
        }
        plan.discarded = true;
    }

    private buildPreparedSet(plan: PreparedSetPlan<TData, TWriteMetadata>): PreparedStorageSet {
        const assertCurrent = (): void => this.assertPreparedPlanCurrent(plan);
        return {
            isCurrent: () => this.isPreparedPlanCurrent(plan),
            get requestMaterialization() {
                const request = plan.cloned?.requestMaterialization;
                if (!request) {
                    return undefined;
                }
                return (signal: AbortSignal): Promise<void> => {
                    const started = performance.now();
                    try {
                        assertCurrent();
                        return runWithAutomergeStorageMutationOwner(plan.transaction.commitOwner, () =>
                            request(signal)
                        );
                    } finally {
                        performance.measure('automerge-storage-materialization-handoff-task', {
                            start: started,
                            end: performance.now(),
                        });
                        performance.clearMeasures('automerge-storage-materialization-handoff-task');
                    }
                };
            },
            clone: () => this.clonePreparedDocument(plan),
            materialize: () => this.materializePreparedCandidate(plan),
            stage: () => this.stagePreparedCandidate(plan),
            discard: () => this.discardPreparedCandidate(plan),
        };
    }
}
