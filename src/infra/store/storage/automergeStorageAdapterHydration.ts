import {
    forgetLastHydratedDocument,
    releaseAdapterPendingWrite,
    releaseUnclaimedSupersededPendings,
    type AutomergeStorageAdapterState,
} from './automergeStorageAdapterState';
import { parseAutomergeJsonValue } from './automergeStorageJsonValue';
import { getActiveAutomergeStoragePreview } from './automergeStoragePreview';
import { getAutomergeStoragePort } from './automergeStorageRuntime';
import {
    computeAbsentSlotRevisionState,
    selectActivePendingsOnAbsentHydrate,
    settleSupersededPendingsOnAbsentHydrate,
} from './partitionAbsentSlotPendings';
import { selectActivePendingWrites } from './rebaseAdapterPendingWrites';

import type { AutomergeStorageAdapterAuthority } from './automergeStorageAdapterAuthority';
import type { AutomergeStorageSlotCodec } from './automergeStorageAdapterCodec';
import type { AutomergeStorageAdapterProjection } from './automergeStorageAdapterProjection';
import type { AutomergeStorageReadableDoc } from './automergeStorageProtocolTypes';
import type { StorageHydrateOptions } from './types';

export type AutomergeStorageHydrationDeps<TData, TWriteMetadata> = {
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    authority: AutomergeStorageAdapterAuthority<TData, TWriteMetadata>;
    projection: AutomergeStorageAdapterProjection<TData, TWriteMetadata>;
};

type PresentHydrationInput = {
    doc: AutomergeStorageReadableDoc;
    heads: readonly string[] | undefined;
    headsKey: string | null;
    incomingValues: readonly unknown[];
    options: StorageHydrateOptions | undefined;
    isCurrentProjection: () => boolean;
};

type AbsentHydrationInput = {
    doc: AutomergeStorageReadableDoc;
    options: StorageHydrateOptions | undefined;
    isCurrentProjection: () => boolean;
};

type AbsentSlotCriteria = {
    committedSetRevision: number;
    hydrateEntryRevision: number;
    missingJson: string;
    slotWasPresent: boolean;
};

type AbsentHydrationPreparation<TData> = {
    criteria: AbsentSlotCriteria;
    visibleBeforeJson: string;
    priorCommittedCacheRevision: number;
    priorCommittedSetRevision: number;
    missingValue: TData | null;
};

/**
 * The hydrate state machine: reads a present or absent document authority,
 * updates the committed baseline through the authority owner, applies the
 * pending-on-hydrate policies and retires superseded local intent. It owns no
 * authority fields of its own.
 */
export class AutomergeStorageAdapterHydration<TData, TWriteMetadata> {
    private state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    private codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
    private authority: AutomergeStorageAdapterAuthority<TData, TWriteMetadata>;
    private projection: AutomergeStorageAdapterProjection<TData, TWriteMetadata>;

    constructor(deps: AutomergeStorageHydrationDeps<TData, TWriteMetadata>) {
        this.state = deps.state;
        this.codec = deps.codec;
        this.authority = deps.authority;
        this.projection = deps.projection;
    }

    hydrate(options?: StorageHydrateOptions): boolean {
        const state = this.state;
        if (getActiveAutomergeStoragePreview() !== null) {
            return false;
        }
        const port = getAutomergeStoragePort();
        const generation = state.projectionGeneration;
        const projectionEpoch = state.acceptedAuthorityEpoch;
        const isCurrentProjection = (): boolean =>
            state.projectionGeneration === generation && state.acceptedAuthorityEpoch === projectionEpoch;
        const doc = port?.getDoc(state.docId);
        if (!doc || !isCurrentProjection()) {
            return false;
        }

        state.hasObservedDocumentAuthority = true;

        const hydrationHeads = this.readHydrationHeads({ port, docId: state.docId, isCurrentProjection });
        if (!hydrationHeads) {
            return false;
        }
        const { heads, headsKey } = hydrationHeads;
        if (headsKey !== null && headsKey === state.lastHydratedHeads) {
            return false;
        }

        const incomingValues = this.codec.readRawDocumentValues(doc);
        if (!isCurrentProjection()) {
            return false;
        }
        if (incomingValues) {
            return this.hydratePresentSlot({
                doc,
                heads,
                headsKey,
                incomingValues,
                options,
                isCurrentProjection,
            });
        }
        return this.hydrateAbsentSlot({ doc, options, isCurrentProjection });
    }

    private readHydrationHeads(input: {
        port: ReturnType<typeof getAutomergeStoragePort>;
        docId: string;
        isCurrentProjection: () => boolean;
    }): { heads: readonly string[] | undefined; headsKey: string | null } | undefined {
        const heads = input.port?.getDocHeads?.(input.docId);
        if (!input.isCurrentProjection()) {
            return undefined;
        }
        let headsKey: string | null = null;
        if (heads) {
            headsKey = heads.join(',');
        }
        return { heads, headsKey };
    }

    private hydratePresentSlot(input: PresentHydrationInput): boolean {
        const state = this.state;
        const optionsIn = state.options;

        // §119.1 — single strip pass via one JSON round-trip (the
        // Automerge proxy deref + undefined strip are unavoidable).
        // §119.2 — compare incoming against cached incoming rather
        // than re-stringifying cachedValue; 2 JSON ops per hydrate
        // instead of 3–4.
        const incomingJson = JSON.stringify(input.incomingValues);
        const priorCommittedSetRevision = state.committedSetRevision;
        const initialActivePendings = selectActivePendingWrites(
            state.pendingWritesByOwner.values(),
            priorCommittedSetRevision
        );
        const visiblePending = initialActivePendings.find((pending) => pending.revision > state.committedCacheRevision);
        if (this.shouldSkipPresentHydration({ incomingJson, visiblePending, optionsIn })) {
            return false;
        }
        const rawValues = parseAutomergeJsonValue(incomingJson);
        if (!Array.isArray(rawValues)) {
            throw new TypeError('Automerge storage incoming values are not an array');
        }
        const crdtData = this.codec.decodeClonedValues(rawValues);
        if (crdtData === undefined || !input.isCurrentProjection()) {
            return false;
        }

        const localSeed = state.cachedValue;
        const priorCommittedCacheRevision = state.committedCacheRevision;
        const authorityRevision = ++state.nextRevision;
        let inboundPurpose: 'baseline' | 'visible' = 'visible';
        if (visiblePending) {
            inboundPurpose = 'baseline';
        }
        const acceptedValue = this.codec.keepLocalRuntimeState(
            this.codec.guardInboundValue(this.codec.mergePartialAuthority(localSeed, crdtData), inboundPurpose),
            localSeed,
            input.options
        );
        if (!input.isCurrentProjection()) {
            return false;
        }
        state.committedCacheValue = acceptedValue;
        state.committedAuthorityDocument = input.doc;
        const rawSnapshot = state.sameHeads.captureHeads(() => input.heads);
        state.sameHeads.acceptDecoded({
            document: input.doc,
            key: state.key,
            headsBefore: rawSnapshot,
            currentHeads: rawSnapshot ?? undefined,
            decodedPresent: true,
            matchesDecoded: rawValues.length === 1 && Object.is(acceptedValue, crdtData),
        });
        state.committedCacheIsDeferred = false;
        state.committedSlotPresent = true;
        state.committedCacheRevision = authorityRevision;
        state.committedSetRevision = state.committedCacheRevision;
        releaseUnclaimedSupersededPendings(state, priorCommittedSetRevision);
        state.absencePresentation = 'default';
        state.acceptedAuthorityEpoch += 1;

        const activePendings = selectActivePendingWrites(
            state.pendingWritesByOwner.values(),
            priorCommittedSetRevision
        );
        const presentAuthority = {
            kind: 'present' as const,
            authorityValue: crdtData,
            rawValueCount: rawValues.length,
            document: input.doc,
        };
        const minRevision = Math.max(priorCommittedCacheRevision, priorCommittedSetRevision);
        if (!this.authority.rebasePendingsOnHydrate(activePendings, presentAuthority, minRevision, input.options)) {
            return false;
        }
        releaseUnclaimedSupersededPendings(state, state.committedSetRevision);
        this.projection.recomputeCachedValue();
        state.lastHydratedJson = incomingJson;
        state.lastHydratedHeads = input.headsKey;
        return true;
    }

    private shouldSkipPresentHydration(input: {
        incomingJson: string;
        visiblePending: { revision: number } | undefined;
        optionsIn: AutomergeStorageAdapterState<TData, TWriteMetadata>['options'];
    }): boolean {
        if (input.incomingJson !== this.state.lastHydratedJson) {
            return false;
        }
        if (input.optionsIn?.rebasePendingOnDocumentChange && input.optionsIn.rebasePending && input.visiblePending) {
            return false;
        }
        return true;
    }

    private hydrateAbsentSlot(input: AbsentHydrationInput): boolean {
        const state = this.state;
        const hydrateMissing = state.options?.hydrateMissing;
        if (hydrateMissing && this.hasAbsentHydrationTarget(state)) {
            const prepared = this.prepareAbsentHydration(input, hydrateMissing);
            if (!prepared) {
                return false;
            }
            return this.applyAbsentHydration(input, prepared);
        }
        return this.clearAbsentAuthority(input);
    }

    private hasAbsentHydrationTarget(state: AutomergeStorageAdapterState<TData, TWriteMetadata>): boolean {
        return state.cachedValue !== null || state.committedCacheValue !== null || state.pendingWritesByOwner.size > 0;
    }

    private prepareAbsentHydration(
        input: AbsentHydrationInput,
        hydrateMissing: () => TData
    ): AbsentHydrationPreparation<TData> | null {
        const state = this.state;
        const slotWasPresent = state.committedSlotPresent || state.committedCacheIsDeferred;
        const visibleBeforeJson = JSON.stringify(state.cachedValue);
        const missingRaw = state.toDocSafe(hydrateMissing());
        const criteria: AbsentSlotCriteria = {
            committedSetRevision: state.committedSetRevision,
            hydrateEntryRevision: state.nextRevision,
            missingJson: JSON.stringify(missingRaw),
            slotWasPresent,
        };
        const initialActivePendings = selectActivePendingsOnAbsentHydrate({
            ...criteria,
            pendingWrites: state.pendingWritesByOwner.values(),
        });
        const priorCommittedCacheRevision = state.committedCacheRevision;
        const priorCommittedSetRevision = state.committedSetRevision;
        let missingInboundPurpose: 'baseline' | 'visible' = 'visible';
        if (initialActivePendings.some((pending) => pending.revision > state.committedCacheRevision)) {
            missingInboundPurpose = 'baseline';
        }
        const missingValue = this.codec.keepLocalRuntimeState(
            this.codec.guardInboundValue(missingRaw, missingInboundPurpose),
            state.cachedValue ?? state.committedCacheValue,
            input.options
        );
        if (!input.isCurrentProjection()) {
            return null;
        }
        return {
            criteria,
            visibleBeforeJson,
            priorCommittedCacheRevision,
            priorCommittedSetRevision,
            missingValue,
        };
    }

    private applyAbsentHydration(input: AbsentHydrationInput, prepared: AbsentHydrationPreparation<TData>): boolean {
        const state = this.state;
        const { activePendings, releasedSuperseded, maxSupersededClaimedRevision } =
            settleSupersededPendingsOnAbsentHydrate({
                ...prepared.criteria,
                pendingWrites: state.pendingWritesByOwner.values(),
                releasePendingWrite: (pending) => releaseAdapterPendingWrite(state, pending),
            });
        const visibleUnchanged =
            activePendings.length === 0 && prepared.visibleBeforeJson === JSON.stringify(prepared.missingValue);
        state.committedAuthorityDocument = input.doc;
        state.sameHeads.clear();
        state.committedCacheIsDeferred = false;
        state.committedSlotPresent = false;
        forgetLastHydratedDocument(state);
        if (state.pendingWritesByOwner.size === 0 && !releasedSuperseded && visibleUnchanged) {
            return false;
        }
        ({
            committedCacheRevision: state.committedCacheRevision,
            committedSetRevision: state.committedSetRevision,
            nextRevision: state.nextRevision,
        } = computeAbsentSlotRevisionState({
            slotWasPresent: prepared.criteria.slotWasPresent,
            pendingCount: state.pendingWritesByOwner.size,
            maxSupersededClaimedRevision,
            committedCacheRevision: state.committedCacheRevision,
            committedSetRevision: state.committedSetRevision,
            nextRevision: state.nextRevision,
        }));
        state.committedCacheValue = prepared.missingValue;
        state.absencePresentation = prepared.missingValue === null ? 'null' : 'default';
        state.acceptedAuthorityEpoch += 1;
        if (
            !this.authority.rebasePendingsOnHydrate(
                activePendings,
                { kind: 'absent', fallbackBaseValue: null },
                Math.max(prepared.priorCommittedCacheRevision, prepared.priorCommittedSetRevision),
                input.options
            )
        ) {
            return false;
        }
        this.projection.recomputeCachedValue();
        return !visibleUnchanged || JSON.stringify(state.cachedValue) !== prepared.visibleBeforeJson;
    }

    private clearAbsentAuthority(input: AbsentHydrationInput): boolean {
        const state = this.state;
        if (input.isCurrentProjection()) {
            state.committedSlotPresent = false;
            state.sameHeads.clear();
            if (state.committedCacheValue === null) {
                state.committedCacheIsDeferred = false;
                state.committedAuthorityDocument = input.doc;
            }
            state.lastHydratedHeads = null;
        }
        return false;
    }
}
