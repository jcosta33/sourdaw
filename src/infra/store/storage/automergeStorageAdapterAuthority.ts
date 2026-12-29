import { logger } from '#/infra/logger/appLogger';

import type { AutomergeStorageSlotCodec } from './automergeStorageAdapterCodec';
import type { AutomergeStorageAdapterProjection } from './automergeStorageAdapterProjection';
import {
    forgetLastHydratedDocument,
    notifyDeferredChange,
    releaseAdapterPendingWrite,
    releaseUnclaimedSupersededPendings,
    type AdapterPendingWrite,
    type AutomergeStorageAdapterState,
} from './automergeStorageAdapterState';
import { captureCrdtSlotPresence } from './captureCrdtSlotPresence';
import { MAX_PENDING_REBASE_PASSES, type AutomergeStorageReadableDoc } from './automergeStorageProtocolTypes';
import {
    rebaseAdapterPendingWrites,
    selectActivePendingWrites,
    type RebaseAuthoritySnapshot,
    type RebaseablePendingWrite,
} from './rebaseAdapterPendingWrites';
import { getAutomergeStoragePort } from './automergeStorageRuntime';
import type { StorageHydrateOptions } from './types';

export type AutomergeStorageAuthorityDeps<TData, TWriteMetadata> = {
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    projection: AutomergeStorageAdapterProjection<TData, TWriteMetadata>;
};

type SameHeadsCommittedWrite<TData, TWriteMetadata> = {
    pending: AdapterPendingWrite<TData, TWriteMetadata>;
    execution: NonNullable<AdapterPendingWrite<TData, TWriteMetadata>['claimedExecution']>;
    claimRevision: number;
    committedValue: TData | null;
    document: AutomergeStorageReadableDoc;
    documentHeads: readonly string[] | null;
    isCurrentProjection: () => boolean;
};

/** One adapter's committed authority: the cache/committed pair, revisions and authority epochs, deferred baseline, conflict/commit settlement and the three-way rebase of pending intent over fresh document truth. Hydration asks this owner to accept a baseline; it never writes document truth itself. */
export class AutomergeStorageAdapterAuthority<TData, TWriteMetadata> {
    private state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    private codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    private projection: AutomergeStorageAdapterProjection<TData, TWriteMetadata>;
    constructor(deps: AutomergeStorageAuthorityDeps<TData, TWriteMetadata>) {
        this.state = deps.state;
        this.codec = deps.codec;
        this.projection = deps.projection;
    }
    private reprojectCommittedValue(): void {
        const state = this.state;
        const canReproject =
            state.options?.reprojectCommittedOnAbort &&
            !state.committedCacheIsDeferred &&
            state.committedCacheValue !== null;
        const document = canReproject ? getAutomergeStoragePort()?.getDoc(state.docId) : undefined;
        if (document === undefined) {
            return;
        }
        try {
            const decoded = this.codec.decodeDocumentValue(document);
            if (decoded !== undefined) {
                const baseline = this.codec.guardInboundValue(decoded, 'baseline');
                const reprojected = this.codec.keepLocalRuntimeState(baseline, state.cachedValue, {
                    keepLocalRuntimeState: true,
                });
                state.committedAuthorityDocument = document;
                forgetLastHydratedDocument(state);
                if (!this.codec.sameDurableValue(reprojected, state.committedCacheValue)) {
                    state.committedCacheValue = reprojected;
                }
            }
        } catch (error) {
            logger.warn('[AutomergeStorage] abort re-projection failed:', error);
        }
    }

    abortPendingWrite(pending: AdapterPendingWrite<TData, TWriteMetadata>): void {
        if (!releaseAdapterPendingWrite(this.state, pending)) {
            return;
        }
        const visibleBefore = this.state.cachedValue;
        this.reprojectCommittedValue();
        this.projection.recomputeAndNotify(visibleBefore);
    }

    private retainDeferredBaseline(pending: AdapterPendingWrite<TData, TWriteMetadata>): void {
        const state = this.state;
        if (pending.revision <= state.committedCacheRevision) {
            return;
        }
        state.committedCacheValue = pending.value;
        state.committedCacheIsDeferred = true;
        state.committedAuthorityDocument = undefined;
        state.sameHeads.clear();
        state.committedCacheRevision = pending.revision;
        forgetLastHydratedDocument(state);
    }

    deferPendingWrite(pending: AdapterPendingWrite<TData, TWriteMetadata>): void {
        if (releaseAdapterPendingWrite(this.state, pending)) {
            this.retainDeferredBaseline(pending);
        }
    }

    private runPendingWritesRebase(input: {
        activePendings: readonly AdapterPendingWrite<TData, TWriteMetadata>[];
        authority: RebaseAuthoritySnapshot<TData>;
        document: AutomergeStorageReadableDoc | undefined;
        excludePending?: AdapterPendingWrite<TData, TWriteMetadata>;
        isCurrentAuthority: () => boolean;
        projectLocalState: (authorityValue: TData | null, localValue: TData | null) => TData | null;
        trustProvenanceBaseOnReplay: boolean;
        shouldAdvanceRevision: (pending: AdapterPendingWrite<TData, TWriteMetadata>) => boolean;
    }): void {
        const state = this.state;
        const options = state.options;
        const settledRevisions = new Map<RebaseablePendingWrite<TData, TWriteMetadata>, number>();
        let batch: readonly AdapterPendingWrite<TData, TWriteMetadata>[] = input.activePendings;
        for (let pass = 0; pass < MAX_PENDING_REBASE_PASSES && batch.length > 0; pass += 1) {
            const completed = rebaseAdapterPendingWrites({
                key: state.key,
                activePendings: batch,
                authority: input.authority,
                crdtEntityIdentity: options?.crdtEntityIdentity,
                hasReplayableFlush: !options?.mutateCrdt && !options?.mutateCrdtWithMetadata,
                toCrdt: options?.toCrdt,
                sameDurableValue: (left, right) => this.codec.sameDurableValue(left, right),
                rebasePending: options?.rebasePending,
                freezeMetadata: state.metadataJournal.freeze,
                guardInboundValue: (value, purpose) => this.codec.guardInboundValue(value, purpose),
                projectLocalState: input.projectLocalState,
                captureDocumentPresence: () => captureCrdtSlotPresence(input.document, state.key, state.toDocSafe),
                allocateRevision: () => ++state.nextRevision,
                trustProvenanceBaseOnReplay: input.trustProvenanceBaseOnReplay,
                shouldAdvanceRevision: (pending) => {
                    const ownerPending = state.pendingWritesByOwner.get(pending.write.commitOwner);
                    return ownerPending === pending && input.shouldAdvanceRevision(ownerPending);
                },
                isCurrentPending: (pending, expectedRevision) =>
                    input.isCurrentAuthority() &&
                    state.pendingWritesByOwner.get(pending.write.commitOwner) === pending &&
                    pending.revision === expectedRevision,
            });
            if (!input.isCurrentAuthority()) {
                return;
            }
            for (const [candidate, settledRevision] of completed) {
                if (state.pendingWritesByOwner.get(candidate.write.commitOwner) === candidate) {
                    settledRevisions.set(candidate, settledRevision);
                }
            }
            batch = selectActivePendingWrites(state.pendingWritesByOwner.values(), state.committedSetRevision).filter(
                (candidate) =>
                    candidate !== input.excludePending && settledRevisions.get(candidate) !== candidate.revision
            );
        }
    }

    private rebaseRemainingPendingWrites(input: {
        decoded: TData | undefined;
        fallbackBaseValue: TData | null;
        document: AutomergeStorageReadableDoc | undefined;
        excludePending?: AdapterPendingWrite<TData, TWriteMetadata>;
        isCurrentAuthority: () => boolean;
        trustProvenanceBaseOnReplay: boolean;
        shouldAdvanceRevision: (pending: AdapterPendingWrite<TData, TWriteMetadata>) => boolean;
    }): void {
        const state = this.state;
        let activePendings = selectActivePendingWrites(state.pendingWritesByOwner.values(), state.committedSetRevision);
        if (input.excludePending) {
            activePendings = activePendings.filter((candidate) => candidate !== input.excludePending);
        }
        if (activePendings.length === 0) {
            return;
        }
        let authority: RebaseAuthoritySnapshot<TData> = {
            kind: 'absent',
            fallbackBaseValue: input.fallbackBaseValue,
        };
        if (input.document && input.decoded !== undefined) {
            authority = {
                kind: 'present',
                authorityValue: input.decoded,
                rawValueCount: this.codec.readRawDocumentValues(input.document)?.length ?? 0,
                document: input.document,
            };
        }
        this.runPendingWritesRebase({
            activePendings,
            authority,
            document: input.document,
            excludePending: input.excludePending,
            isCurrentAuthority: input.isCurrentAuthority,
            projectLocalState: (authorityValue, localValue) =>
                this.codec.projectCommitLocalState(authorityValue, localValue),
            trustProvenanceBaseOnReplay: input.trustProvenanceBaseOnReplay,
            shouldAdvanceRevision: input.shouldAdvanceRevision,
        });
    }

    rebasePendingsOnHydrate(
        activePendings: readonly AdapterPendingWrite<TData, TWriteMetadata>[],
        authority: RebaseAuthoritySnapshot<TData>,
        minRevision: number,
        options: StorageHydrateOptions | undefined
    ): boolean {
        const state = this.state;
        if (activePendings.length === 0) {
            return true;
        }
        const hydrateGeneration = state.projectionGeneration;
        const hydrateEpoch = state.acceptedAuthorityEpoch;
        const isCurrentAuthority = (): boolean =>
            state.projectionGeneration === hydrateGeneration && state.acceptedAuthorityEpoch === hydrateEpoch;
        this.runPendingWritesRebase({
            activePendings,
            authority,
            document: state.committedAuthorityDocument,
            isCurrentAuthority,
            projectLocalState: (authorityValue, localValue) =>
                this.codec.keepLocalRuntimeState(authorityValue, localValue, options),
            trustProvenanceBaseOnReplay: false,
            shouldAdvanceRevision: (candidate) => candidate.revision > minRevision,
        });
        return isCurrentAuthority();
    }

    settleStaleCommittedWrite(pending: AdapterPendingWrite<TData, TWriteMetadata>, claimRevision: number): void {
        const state = this.state;
        if (!releaseAdapterPendingWrite(state, pending)) {
            return;
        }
        const visibleBefore = state.cachedValue;
        if (claimRevision > state.committedCacheRevision) {
            state.committedCacheRevision = claimRevision;
        }
        state.committedSetRevision = Math.max(state.committedSetRevision, claimRevision);
        releaseUnclaimedSupersededPendings(state, state.committedSetRevision);
        state.acceptedAuthorityEpoch += 1;
        const authorityEpoch = state.acceptedAuthorityEpoch;
        const generation = state.projectionGeneration;
        const isCurrentAuthority = (): boolean =>
            state.projectionGeneration === generation && state.acceptedAuthorityEpoch === authorityEpoch;
        const document = getAutomergeStoragePort()?.getDoc(state.docId);
        const decoded = document ? this.codec.decodeDocumentValue(document) : undefined;
        if (!isCurrentAuthority()) {
            return;
        }
        this.rebaseRemainingPendingWrites({
            decoded,
            fallbackBaseValue: null,
            document,
            isCurrentAuthority,
            trustProvenanceBaseOnReplay: true,
            shouldAdvanceRevision: (candidate) => candidate.revision > state.committedCacheRevision,
        });
        if (!isCurrentAuthority()) {
            return;
        }
        this.projection.recomputeAndNotify(visibleBefore);
    }

    acceptAuthorityBaseline(
        document: AutomergeStorageReadableDoc,
        projected: TData | null,
        slotPresent: boolean
    ): void {
        const state = this.state;
        state.hasObservedDocumentAuthority = true;
        state.committedCacheValue = projected;
        state.committedAuthorityDocument = document;
        state.sameHeads.clear();
        state.committedCacheIsDeferred = false;
        state.committedSlotPresent = slotPresent;
        if (slotPresent) {
            state.absencePresentation = 'default';
        }
        forgetLastHydratedDocument(state);
        state.acceptedAuthorityEpoch += 1;
    }

    private resolveConflictLocalRuntimeSource(): TData | null {
        const state = this.state;
        if (
            state.inFlightCommittedLocal !== null &&
            state.inFlightCommittedLocal.execution.isCurrent() &&
            state.inFlightCommittedLocal.generation === state.projectionGeneration &&
            state.inFlightCommittedLocal.projectionEpoch === state.acceptedAuthorityEpoch
        ) {
            return state.inFlightCommittedLocal.pending.value;
        }
        return state.committedCacheValue;
    }

    recordWriteConflictAuthority(pending: AdapterPendingWrite<TData, TWriteMetadata>, claimRevision: number): void {
        const state = this.state;
        const options = state.options;
        const execution = pending.claimedExecution;
        if (!execution?.isCurrent()) {
            return;
        }
        const generation = state.projectionGeneration;
        const projectionEpoch = state.acceptedAuthorityEpoch;
        const isCurrentProjection = (): boolean =>
            execution.isCurrent() &&
            state.projectionGeneration === generation &&
            state.acceptedAuthorityEpoch === projectionEpoch;
        const document = getAutomergeStoragePort()?.getDoc(state.docId);
        if (!document || !isCurrentProjection()) {
            return;
        }
        const projection = this.resolveConflictAuthorityProjection(document, isCurrentProjection);
        if (!projection) {
            return;
        }
        const { decoded } = projection;
        let { projected } = projection;
        const conflictLocalSource = this.resolveConflictLocalRuntimeSource();
        if (options?.preserveLocalRuntimeStateOnRecompute && projected !== null && conflictLocalSource !== null) {
            projected = this.codec.keepLocalRuntimeState(projected, conflictLocalSource, {
                keepLocalRuntimeState: true,
            });
        }
        if (!isCurrentProjection()) {
            return;
        }
        const priorCommittedCacheRevision = state.committedCacheRevision;
        // The claim was refused, so it advances the visible authority baseline only through the value it had captured. It did not publish a local set and therefore cannot supersede owners authored after that set.
        state.committedCacheRevision = Math.max(state.committedCacheRevision, claimRevision);
        this.acceptAuthorityBaseline(document, projected, decoded !== undefined);
        const conflictAuthorityEpoch = state.acceptedAuthorityEpoch;
        this.rebaseRemainingPendingWrites({
            decoded,
            fallbackBaseValue: null,
            document,
            excludePending: pending,
            isCurrentAuthority: () =>
                execution.isCurrent() &&
                state.projectionGeneration === generation &&
                state.acceptedAuthorityEpoch === conflictAuthorityEpoch,
            trustProvenanceBaseOnReplay: false,
            shouldAdvanceRevision: (candidate) => candidate.revision > priorCommittedCacheRevision,
        });
    }

    private resolveConflictAuthorityProjection(
        document: AutomergeStorageReadableDoc,
        isCurrentProjection: () => boolean
    ): { decoded: TData | undefined; projected: TData | null } | null {
        const decoded = this.codec.decodeDocumentValue(document);
        if (!isCurrentProjection()) {
            return null;
        }
        const projected = this.projectAuthorityValue({
            decoded,
            localValue: this.state.cachedValue,
            purpose: 'baseline',
        });
        if (!isCurrentProjection()) {
            return null;
        }
        return { decoded, projected };
    }

    private recordCurrentCommittedWrite(
        pending: AdapterPendingWrite<TData, TWriteMetadata>,
        claimRevision: number,
        committedValue: TData | null,
        execution: NonNullable<AdapterPendingWrite<TData, TWriteMetadata>['claimedExecution']>
    ): void {
        const state = this.state;
        const projectionEpoch = state.acceptedAuthorityEpoch;
        const generation = state.projectionGeneration;
        const isCurrentProjection = (): boolean =>
            execution.isCurrent() &&
            state.projectionGeneration === generation &&
            state.acceptedAuthorityEpoch === projectionEpoch;
        const document = getAutomergeStoragePort()?.getDoc(state.docId);
        if (!document) {
            throw new Error(`Automerge storage committed document is unavailable: ${state.docId}`);
        }
        if (!isCurrentProjection()) {
            this.settleStaleCommittedWrite(pending, claimRevision);
            return;
        }
        const documentHeads = this.codec.captureDocHeadsSnapshot();
        state.committedSetRevision = Math.max(state.committedSetRevision, claimRevision);
        releaseUnclaimedSupersededPendings(state, state.committedSetRevision);
        if (
            this.tryRecordSameHeadsCommit({
                pending,
                execution,
                claimRevision,
                committedValue,
                document,
                documentHeads,
                isCurrentProjection,
            })
        ) {
            return;
        }

        const projection = this.projectCommittedAuthorityValue({
            pending,
            claimRevision,
            document,
            isCurrentProjection,
        });
        if (!projection) {
            return;
        }
        const { decoded, projected } = projection;
        if (!releaseAdapterPendingWrite(state, pending)) {
            return;
        }
        const visibleBefore = state.cachedValue;

        state.committedCacheRevision = Math.max(state.committedCacheRevision, claimRevision);
        state.committedSetRevision = Math.max(state.committedSetRevision, claimRevision);
        releaseUnclaimedSupersededPendings(state, state.committedSetRevision);
        this.acceptAuthorityBaseline(document, projected, decoded !== undefined);
        state.sameHeads.acceptDecoded({
            document,
            key: state.key,
            headsBefore: documentHeads,
            currentHeads: this.codec.captureDocHeadsSnapshot() ?? undefined,
            decodedPresent: decoded !== undefined,
            matchesDecoded: Object.is(projected, decoded),
        });
        const authorityEpoch = state.acceptedAuthorityEpoch;
        const isCurrentAuthority = (): boolean =>
            state.projectionGeneration === generation && state.acceptedAuthorityEpoch === authorityEpoch;
        this.rebaseRemainingPendingWrites({
            decoded,
            fallbackBaseValue: null,
            document,
            isCurrentAuthority,
            trustProvenanceBaseOnReplay: true,
            shouldAdvanceRevision: (candidate) => candidate.revision > state.committedCacheRevision,
        });
        if (!isCurrentAuthority()) {
            return;
        }
        this.projection.recomputeAndNotify(visibleBefore);
    }

    private projectCommittedAuthorityValue(input: {
        pending: AdapterPendingWrite<TData, TWriteMetadata>;
        claimRevision: number;
        document: AutomergeStorageReadableDoc;
        isCurrentProjection: () => boolean;
    }): { decoded: TData | undefined; projected: TData | null } | null {
        const state = this.state;
        const options = state.options;
        const decoded = this.codec.decodeDocumentValue(input.document);
        if (!input.isCurrentProjection()) {
            this.settleStaleCommittedWrite(input.pending, input.claimRevision);
            return null;
        }
        // A later owner may already be visible. Only this owner's view (with explicit local edits projected into it) belongs in its committed baseline.
        const localValue = this.resolveAuthorityLocalValue(input.pending);
        const projectionPurpose = input.pending.revision === state.cachedRevision ? 'visible' : 'baseline';
        let projected = this.projectAuthorityValue({ decoded, localValue, purpose: projectionPurpose });
        if (decoded !== undefined) {
            if (!input.isCurrentProjection()) {
                this.settleStaleCommittedWrite(input.pending, input.claimRevision);
                return null;
            }
            const currentLocalValue = this.resolveAuthorityLocalValue(input.pending);
            if (projected !== null && currentLocalValue !== null && options?.projectCommittedLocalState) {
                projected = this.codec.projectCommitLocalState(projected, currentLocalValue);
            }
        }
        if (!input.isCurrentProjection()) {
            this.settleStaleCommittedWrite(input.pending, input.claimRevision);
            return null;
        }
        return { decoded, projected };
    }
    private resolveAuthorityLocalValue(pending: AdapterPendingWrite<TData, TWriteMetadata>): TData | null {
        return this.state.options?.preserveLocalRuntimeStateOnRecompute ? pending.value : this.state.cachedValue;
    }

    private projectAuthorityValue(input: {
        decoded: TData | undefined;
        localValue: TData | null;
        purpose: 'baseline' | 'visible';
    }): TData | null {
        const state = this.state;
        if (input.decoded === undefined) {
            if (state.absencePresentation === 'null') {
                return null;
            }
            let missing: TData | null = null;
            if (state.options?.hydrateMissing) {
                missing = state.toDocSafe(state.options.hydrateMissing());
            }
            return this.codec.guardInboundValue(missing, input.purpose);
        }
        return this.codec.guardInboundValue(
            this.codec.mergePartialAuthority(input.localValue, input.decoded),
            input.purpose
        );
    }

    private tryRecordSameHeadsCommit(input: SameHeadsCommittedWrite<TData, TWriteMetadata>): boolean {
        const state = this.state;
        const pending = input.pending;
        const canReuseSameHeads = [
            input.execution.didCommitSameHeads?.() === true,
            state.sameHeads.enabled,
            pending.revision === input.claimRevision,
            pending.revision === state.cachedRevision,
            Object.is(pending.value, input.committedValue),
            state.pendingWritesByOwner.size === 1,
            state.pendingWritesByOwner.get(pending.write.commitOwner) === pending,
        ];
        if (!canReuseSameHeads.every(Boolean)) {
            return false;
        }
        const guardedSameHeads = this.codec.guardInboundValue(input.committedValue, 'visible');
        if (!input.isCurrentProjection()) {
            this.settleStaleCommittedWrite(pending, input.claimRevision);
            return true;
        }
        if (!Object.is(guardedSameHeads, input.committedValue) || !releaseAdapterPendingWrite(state, pending)) {
            return false;
        }
        const visibleBefore = state.cachedValue;
        state.committedCacheRevision = Math.max(state.committedCacheRevision, input.claimRevision);
        state.committedSetRevision = Math.max(state.committedSetRevision, input.claimRevision);
        releaseUnclaimedSupersededPendings(state, state.committedSetRevision);
        const headsUnchanged = state.sameHeads.matchesHeads(input.documentHeads, this.codec.captureDocHeadsSnapshot());
        this.acceptAuthorityBaseline(input.document, guardedSameHeads, true);
        state.sameHeads.recordBaseline(headsUnchanged ? input.documentHeads : null, headsUnchanged);
        this.projection.recomputeAndNotify(visibleBefore);
        return true;
    }

    recordCommittedWrite(
        pending: AdapterPendingWrite<TData, TWriteMetadata>,
        claimRevision: number,
        committedValue: TData | null
    ): void {
        const state = this.state;
        const execution = pending.claimedExecution;
        if (!execution || !execution.isCurrent()) {
            return;
        }
        const previousInFlightCommittedLocal = state.inFlightCommittedLocal;
        state.inFlightCommittedLocal = {
            execution,
            pending,
            generation: state.projectionGeneration,
            projectionEpoch: state.acceptedAuthorityEpoch,
        };
        try {
            this.recordCurrentCommittedWrite(pending, claimRevision, committedValue, execution);
        } finally {
            state.inFlightCommittedLocal = previousInFlightCommittedLocal;
        }
    }

    /** Audit CC-2 — drop this projection so the outgoing project's value cannot survive an authority switch. Pending writes are released (never flushed: they belong to the replaced document), and the cache falls back to the store's declared default. */
    resetProjection(): void {
        const state = this.state;
        const options = state.options;
        state.projectionGeneration += 1;
        for (const pending of [...state.pendingWritesByOwner.values()]) {
            releaseAdapterPendingWrite(state, pending);
        }
        const visibleBefore = state.cachedValue;
        const generation = state.projectionGeneration;
        const projectionEpoch = state.acceptedAuthorityEpoch;
        const defaultValue = options?.hydrateMissing ? state.toDocSafe(options.hydrateMissing()) : null;
        if (state.projectionGeneration !== generation || state.acceptedAuthorityEpoch !== projectionEpoch) {
            return;
        }

        state.hasObservedDocumentAuthority = true;
        state.committedCacheValue = defaultValue;
        state.committedAuthorityDocument = undefined;
        state.sameHeads.clear();
        state.committedCacheIsDeferred = false;
        state.committedSlotPresent = false;
        state.committedCacheRevision = ++state.nextRevision;
        state.committedSetRevision = state.committedCacheRevision;
        state.absencePresentation = 'default';
        state.cachedValue = defaultValue;
        state.cachedRevision = state.committedCacheRevision;
        state.lastHydratedJson = null;
        state.lastHydratedHeads = null;
        state.acceptedAuthorityEpoch += 1;
        if (!Object.is(visibleBefore, state.cachedValue)) {
            notifyDeferredChange(state);
        }
    }
}
