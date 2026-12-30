import { keepLiveSaveWrittenFields } from '../../models/SaveWrittenDeviceFields';
import { keepLiveTrackViewFields } from '../../models/TrackViewFields';
import { getTrackState, type TrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import { markerStore, type MarkerStoreState } from '../../stores/markerStore';

import { type CombinedStateRestorePlan } from './combinedStateRestorePlan';
import { planMarkerStateRestoreTransition } from './planMarkerStateRestoreTransition';
import { type PreparedHandle } from './preparedHandle';
import { type PreparedLocalState } from './preparedLocalState';
import { timeOperationStateCodec } from './timeOperationStateCodec';
import { type TransactionPhase } from './transactionPhase';
import { UnrecoveredTimeOperationStateError } from './unrecoveredTimeOperationStateError';

export type PreparedLocalTimeOperationState = {
    state: PreparedLocalState;
    createHandle: () => PreparedHandle;
    isStillPrepared: () => boolean;
};

export function prepareLocalTimeOperationState(plan: CombinedStateRestorePlan): PreparedLocalTimeOperationState | null {
    const state = capturePreparedLocalState(plan);
    if (!state) {
        return null;
    }
    return {
        state,
        createHandle: () => createLocalHandle(state),
        isStillPrepared: () => localStateIsStillPrepared(state),
    };
}

function capturePreparedLocalState(plan: CombinedStateRestorePlan): PreparedLocalState | null {
    const capturedTrackState = getTrackState();
    if (!capturedTrackState) {
        return null;
    }

    const expectedTrackSnapshot = plan.local.expected.trackState;
    const replacementTrackSnapshot = plan.local.replacement.trackState;
    if (!timeOperationStateCodec.trackStateMatchesSnapshot(capturedTrackState, expectedTrackSnapshot)) {
        return null;
    }
    const decodedReplacement = timeOperationStateCodec.decodeTrackState(replacementTrackSnapshot);
    if (!decodedReplacement) {
        return null;
    }
    const savedFieldsKept = keepLiveSaveWrittenFields(decodedReplacement.tracks, capturedTrackState.tracks);
    const replacementTrackState = {
        ...capturedTrackState,
        tracks: keepLiveTrackViewFields(savedFieldsKept, capturedTrackState.tracks),
    };

    const trackFields = {
        capturedTrackState,
        capturedTrackSnapshot: expectedTrackSnapshot,
        replacementTrackState,
        replacementTrackSnapshot,
        trackHasChanges: !timeOperationStateCodec.valuesEqual(capturedTrackState.tracks, replacementTrackState.tracks),
    };
    if (plan.scope === 'global') {
        const markerTransition = planMarkerStateRestoreTransition({
            capturedMarkerState: markerStore.value,
            expectedMarkerSnapshot: plan.local.expected.markerState,
            replacementMarkerSnapshot: plan.local.replacement.markerState,
        });
        return markerTransition ? { ...trackFields, ...markerTransition } : null;
    }

    return {
        ...trackFields,
        capturedMarkerState: null,
        capturedMarkerSnapshot: plan.local.expected.markerState,
        replacementMarkerState: null,
        replacementMarkerSnapshot: plan.local.replacement.markerState,
        markerHasChanges: false,
    };
}
function trackMatches(state: TrackState | null, reference: TrackState, snapshot: unknown): boolean {
    if (state !== reference) {
        return false;
    }
    return timeOperationStateCodec.trackStateMatchesSnapshot(state, snapshot);
}

function markerMatches(state: MarkerStoreState | null, reference: MarkerStoreState, snapshot: unknown): boolean {
    if (state !== reference) {
        return false;
    }
    return timeOperationStateCodec.markerStateMatchesSnapshot(state, snapshot);
}

function collectLocalCompensationFailures(input: {
    prepared: PreparedLocalState;
    restoreTrack: boolean;
    restoreMarker: boolean;
    expectedTrackState: TrackState;
    expectedTrackSnapshot: unknown;
    replacementTrackState: TrackState;
    replacementTrackSnapshot: unknown;
    expectedMarkerState: MarkerStoreState | null;
    expectedMarkerSnapshot: unknown;
    replacementMarkerState: MarkerStoreState | null;
    replacementMarkerSnapshot: unknown;
}): unknown[] {
    const failures: unknown[] = [];
    if (input.restoreMarker) {
        const expectedMarkerState = input.expectedMarkerState;
        const replacementMarkerState = input.replacementMarkerState;
        if (!expectedMarkerState || !replacementMarkerState) {
            failures.push(new Error('Marker compensation is missing a complete state pair'));
        } else if (!markerMatches(markerStore.value, expectedMarkerState, input.expectedMarkerSnapshot)) {
            failures.push(new Error('Marker compensation found an unexpected state'));
        } else {
            try {
                markerStore.set(replacementMarkerState);
            } catch (error) {
                failures.push(error);
            }
            if (!markerMatches(markerStore.value, replacementMarkerState, input.replacementMarkerSnapshot)) {
                failures.push(new Error('Marker compensation did not restore the complete state'));
            }
        }
    }

    if (input.restoreTrack) {
        if (!trackMatches(getTrackState(), input.expectedTrackState, input.expectedTrackSnapshot)) {
            failures.push(new Error('Arrangement compensation found an unexpected state'));
        } else {
            try {
                setTrackState(input.replacementTrackState);
            } catch (error) {
                failures.push(error);
            }
            if (!trackMatches(getTrackState(), input.replacementTrackState, input.replacementTrackSnapshot)) {
                failures.push(new Error('Arrangement compensation did not restore the complete state'));
            }
        }
    }
    return failures;
}
type LocalHandleState = {
    prepared: PreparedLocalState;
    hasChanges: boolean;
    phase: TransactionPhase;
};

type LocalHandlePublishInput = {
    expectedTrackState: TrackState;
    expectedTrackSnapshot: unknown;
    replacementTrackState: TrackState;
    replacementTrackSnapshot: unknown;
    expectedMarkerState: MarkerStoreState | null;
    expectedMarkerSnapshot: unknown;
    replacementMarkerState: MarkerStoreState | null;
    replacementMarkerSnapshot: unknown;
    nextPhase: 'applied' | 'closed';
};

function localHandleCanPublish(prepared: PreparedLocalState, input: LocalHandlePublishInput): boolean {
    if (
        !trackMatches(getTrackState(), input.expectedTrackState, input.expectedTrackSnapshot) ||
        !timeOperationStateCodec.trackStateMatchesSnapshot(input.replacementTrackState, input.replacementTrackSnapshot)
    ) {
        return false;
    }
    if (!prepared.markerHasChanges) {
        return true;
    }
    const expectedMarkerState = input.expectedMarkerState;
    const replacementMarkerState = input.replacementMarkerState;
    if (!expectedMarkerState || !replacementMarkerState) {
        return false;
    }
    return (
        markerMatches(markerStore.value, expectedMarkerState, input.expectedMarkerSnapshot) &&
        timeOperationStateCodec.markerStateMatchesSnapshot(replacementMarkerState, input.replacementMarkerSnapshot)
    );
}

function collectTrackPublicationFailure(
    state: LocalHandleState,
    input: LocalHandlePublishInput,
    published: { trackPublished: boolean; markerPublished: boolean }
): unknown[] {
    const failures: unknown[] = [];
    if (
        state.prepared.trackHasChanges &&
        trackMatches(getTrackState(), input.replacementTrackState, input.replacementTrackSnapshot)
    ) {
        published.trackPublished = true;
    } else if (
        state.prepared.trackHasChanges &&
        !trackMatches(getTrackState(), input.expectedTrackState, input.expectedTrackSnapshot)
    ) {
        failures.push(new Error('Arrangement publication left an unexpected state'));
    }
    return failures;
}

function collectMarkerPublicationFailure(
    state: LocalHandleState,
    input: LocalHandlePublishInput,
    published: { trackPublished: boolean; markerPublished: boolean }
): unknown[] {
    const failures: unknown[] = [];
    const replacementMarkerState = input.replacementMarkerState;
    if (
        state.prepared.markerHasChanges &&
        replacementMarkerState &&
        markerMatches(markerStore.value, replacementMarkerState, input.replacementMarkerSnapshot)
    ) {
        published.markerPublished = true;
    } else if (
        state.prepared.markerHasChanges &&
        input.expectedMarkerState &&
        !markerMatches(markerStore.value, input.expectedMarkerState, input.expectedMarkerSnapshot)
    ) {
        failures.push(new Error('Marker publication left an unexpected state'));
    }
    return failures;
}

function handleLocalPublishFailure(
    state: LocalHandleState,
    input: LocalHandlePublishInput,
    error: unknown,
    published: { trackPublished: boolean; markerPublished: boolean }
): never {
    const publicationStateFailures = [
        ...collectTrackPublicationFailure(state, input, published),
        ...collectMarkerPublicationFailure(state, input, published),
    ];
    const compensationFailures = [
        ...publicationStateFailures,
        ...collectLocalCompensationFailures({
            prepared: state.prepared,
            restoreTrack: published.trackPublished,
            restoreMarker: published.markerPublished,
            expectedTrackState: input.replacementTrackState,
            expectedTrackSnapshot: input.replacementTrackSnapshot,
            replacementTrackState: input.expectedTrackState,
            replacementTrackSnapshot: input.expectedTrackSnapshot,
            expectedMarkerState: input.replacementMarkerState,
            expectedMarkerSnapshot: input.replacementMarkerSnapshot,
            replacementMarkerState: input.expectedMarkerState,
            replacementMarkerSnapshot: input.expectedMarkerSnapshot,
        }),
    ];
    state.phase = 'closed';
    if (compensationFailures.length > 0) {
        throw new UnrecoveredTimeOperationStateError(error, compensationFailures);
    }
    throw error;
}

function publishLocalHandle(state: LocalHandleState, input: LocalHandlePublishInput): boolean {
    if (!localHandleCanPublish(state.prepared, input)) {
        state.phase = 'closed';
        return false;
    }

    state.phase = 'publishing';
    const published = { trackPublished: false, markerPublished: false };
    try {
        if (state.prepared.trackHasChanges) {
            setTrackState(input.replacementTrackState);
            published.trackPublished = trackMatches(
                getTrackState(),
                input.replacementTrackState,
                input.replacementTrackSnapshot
            );
            if (!published.trackPublished) {
                throw new Error('Arrangement did not publish the prepared state');
            }
        }
        const replacementMarkerState = input.replacementMarkerState;
        if (state.prepared.markerHasChanges && replacementMarkerState) {
            markerStore.set(replacementMarkerState);
            published.markerPublished = markerMatches(
                markerStore.value,
                replacementMarkerState,
                input.replacementMarkerSnapshot
            );
            if (!published.markerPublished) {
                throw new Error('Markers did not publish the prepared state');
            }
        }
    } catch (error) {
        handleLocalPublishFailure(state, input, error, published);
    }

    state.phase = input.nextPhase;
    return true;
}

function applyLocalHandle(state: LocalHandleState): boolean {
    if (state.phase === 'publishing') {
        return false;
    }
    if (state.phase !== 'prepared') {
        state.phase = 'closed';
        return false;
    }
    const prepared = state.prepared;
    return publishLocalHandle(state, {
        expectedTrackState: prepared.capturedTrackState,
        expectedTrackSnapshot: prepared.capturedTrackSnapshot,
        replacementTrackState: prepared.replacementTrackState,
        replacementTrackSnapshot: prepared.replacementTrackSnapshot,
        expectedMarkerState: prepared.capturedMarkerState,
        expectedMarkerSnapshot: prepared.capturedMarkerSnapshot,
        replacementMarkerState: prepared.replacementMarkerState,
        replacementMarkerSnapshot: prepared.replacementMarkerSnapshot,
        nextPhase: 'applied',
    });
}

function revertLocalHandle(state: LocalHandleState): boolean {
    if (state.phase === 'publishing') {
        return false;
    }
    if (state.phase !== 'applied') {
        state.phase = 'closed';
        return false;
    }
    const prepared = state.prepared;
    return publishLocalHandle(state, {
        expectedTrackState: prepared.replacementTrackState,
        expectedTrackSnapshot: prepared.replacementTrackSnapshot,
        replacementTrackState: prepared.capturedTrackState,
        replacementTrackSnapshot: prepared.capturedTrackSnapshot,
        expectedMarkerState: prepared.replacementMarkerState,
        expectedMarkerSnapshot: prepared.replacementMarkerSnapshot,
        replacementMarkerState: prepared.capturedMarkerState,
        replacementMarkerSnapshot: prepared.capturedMarkerSnapshot,
        nextPhase: 'closed',
    });
}

function createLocalHandle(prepared: PreparedLocalState): PreparedHandle {
    const hasChanges = prepared.trackHasChanges || prepared.markerHasChanges;
    const state: LocalHandleState = {
        prepared,
        hasChanges,
        phase: hasChanges ? 'prepared' : 'closed',
    };
    return {
        name: 'Arrangement',
        hasChanges,
        apply: () => applyLocalHandle(state),
        revert: () => revertLocalHandle(state),
        recoverAfterFailedApply: () => [],
    };
}
function localStateIsStillPrepared(prepared: PreparedLocalState): boolean {
    if (
        !trackMatches(getTrackState(), prepared.capturedTrackState, prepared.capturedTrackSnapshot) ||
        !timeOperationStateCodec.trackStateMatchesSnapshot(
            prepared.replacementTrackState,
            prepared.replacementTrackSnapshot
        )
    ) {
        return false;
    }

    if (prepared.capturedMarkerState === null && prepared.replacementMarkerState === null) {
        return true;
    }
    if (prepared.capturedMarkerState === null || prepared.replacementMarkerState === null) {
        return false;
    }
    return (
        markerMatches(markerStore.value, prepared.capturedMarkerState, prepared.capturedMarkerSnapshot) &&
        timeOperationStateCodec.markerStateMatchesSnapshot(
            prepared.replacementMarkerState,
            prepared.replacementMarkerSnapshot
        )
    );
}
