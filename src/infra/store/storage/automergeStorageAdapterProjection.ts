import { notifyDeferredChange, type AutomergeStorageAdapterState } from './automergeStorageAdapterState';
import { getCurrentAutomergeStorageMutationOwner } from './automergeStorageRuntime';
import { projectAutomergeStorageView } from './projectAutomergeStorageView';

import type { AutomergeStorageSlotCodec } from './automergeStorageAdapterCodec';

export type AutomergeStorageProjectionDeps<TData, TWriteMetadata> = {
    state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;
};

/**
 * One adapter's visible-value projection: combines the committed authority
 * baseline with the pending intent journals and explicit local runtime-state
 * edits to yield `cachedValue`. It decides what `get()` returns, not what the
 * document holds or which write is committed.
 */
export class AutomergeStorageAdapterProjection<TData, TWriteMetadata> {
    private state: AutomergeStorageAdapterState<TData, TWriteMetadata>;
    private codec: AutomergeStorageSlotCodec<TData, TWriteMetadata>;

    constructor(deps: AutomergeStorageProjectionDeps<TData, TWriteMetadata>) {
        this.state = deps.state;
        this.codec = deps.codec;
    }

    recomputeCachedValue(localValue: TData | null = null): void {
        const state = this.state;
        const options = state.options;
        const { value: visibleValue, revision: visibleRevision } = projectAutomergeStorageView(
            { value: state.committedCacheValue, revision: state.committedCacheRevision },
            state.pendingWritesByOwner,
            options?.pendingView,
            { owner: getCurrentAutomergeStorageMutationOwner(), unscopedOwner: state.unscopedCommitOwner }
        );
        state.cachedValue = visibleValue;
        if (
            options?.preserveLocalRuntimeStateOnRecompute &&
            options.projectCommittedLocalState &&
            visibleValue !== null &&
            localValue !== null
        ) {
            state.cachedValue = this.codec.projectCommitLocalState(visibleValue, localValue);
        }
        state.cachedRevision = visibleRevision;
    }

    recomputeAndNotify(visibleBefore: TData | null): void {
        this.recomputeCachedValue();
        if (!Object.is(visibleBefore, this.state.cachedValue)) {
            notifyDeferredChange(this.state);
        }
    }

    projectLocalRuntimeUpdate(value: TData, previousValue: TData): void {
        const state = this.state;
        const options = state.options;
        const projectCommittedLocalState = options?.projectCommittedLocalState;
        if (
            !(options?.preserveLocalRuntimeStateOnRecompute || options?.projectLocalRuntimeUpdatesAcrossOwners) ||
            !projectCommittedLocalState
        ) {
            return;
        }
        const project = (authorityValue: TData): TData =>
            projectCommittedLocalState({ authorityValue, localValue: value, previousLocalValue: previousValue });
        // Only an explicit local edit survives an owner's abort. Its other
        // provisional runtime fields still belong to that owner's value.
        if (state.committedCacheValue !== null) {
            state.committedCacheValue = project(state.committedCacheValue);
        }
        for (const pending of state.pendingWritesByOwner.values()) {
            if (pending.value !== null) {
                pending.value = project(pending.value);
            }
        }
    }

    private retireDeferredCommittedValue(value: TData | null, retireDeferred: boolean): void {
        const state = this.state;
        if (!retireDeferred || !state.committedCacheIsDeferred) {
            return;
        }
        state.committedCacheValue = value;
        state.committedCacheIsDeferred = false;
        state.absencePresentation = value === null ? 'null' : 'default';
    }

    projectCachedValue(value: TData | null, notify: boolean, retire: { retireDeferred: boolean }): void {
        const state = this.state;
        const visibleBefore = state.cachedValue;
        const visiblePending = [...state.pendingWritesByOwner.values()].find(
            (pending) => pending.revision === state.cachedRevision
        );
        if (visiblePending) {
            visiblePending.value = value;
        } else {
            if (!Object.is(state.committedCacheValue, value)) {
                state.sameHeads.clear();
            }
            state.committedCacheValue = value;
            state.absencePresentation = value === null ? 'null' : 'default';
        }
        this.retireDeferredCommittedValue(value, retire.retireDeferred);
        this.recomputeCachedValue(value);
        if (notify && !Object.is(visibleBefore, state.cachedValue)) {
            notifyDeferredChange(state);
        }
    }
}
