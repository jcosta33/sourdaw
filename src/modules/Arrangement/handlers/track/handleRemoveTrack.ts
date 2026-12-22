import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { wireSidechainRoutes } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { isRoutingEditTargetingTrack } from '#/utils/isRoutingEditTargetingTrack';
import { resolveCapturedInsertionIndex } from '#/utils/resolveCapturedInsertionIndex';
import { runAllAsyncEffects } from '#/utils/runEffects';
import { valuesEqual } from '#/utils/structuralEquality';

import { type Track } from '../../models/Track';
import { getAlternativeClips } from '../../models/TrackAlternativeClips';
import { decodeTrackSnapshot } from '../../stores/trackStore';
import { getVcaGroupsState } from '../../stores/vcaGroupStore';
import { buildRoutingPatchesForRemoval } from '../../useCases/buildRoutingPatchesForRemoval';
import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { captureTrackRemovalSnapshot } from '../../useCases/captureTrackRemovalSnapshot';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { projectTrackToLiveStrip } from '../../useCases/projectTrackToLiveStrip';
import { publishTrackRemoved } from '../../useCases/publishTrackRemoved';
import { readCreatedTrackIdFromAction } from '../../useCases/readCreatedTrackIdFromAction';
import { removeTrack } from '../../useCases/removeTrack';
import { removeTrackModulationReferences } from '../../useCases/removeTrackModulationReferences';
import { captureClipReplayPublication } from '../clip/captureClipReplayPublication';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { collectPlannedRemainingTracks } from '../projectTrackThroughPriorBatchActions';

import { recordDiscardedPluginStates } from './discardedPluginStateCarry';
import { readPlannedDisplayTrack } from './readPlannedDisplayTrack';

type RemoveTrackAction = Extract<AppAction, { type: 'removeTrack' }>;
type RestoreTrackAction = Extract<AppAction, { type: 'restoreTrack' }>;
type TrackRemovalSnapshot = NonNullable<ReturnType<typeof captureTrackRemovalSnapshot>>;
type PendingRedoInverseCapture = {
    readonly inverseAction: RestoreTrackAction;
    readonly recordedRedo: NonNullable<HandlerValidationContext['recordedRedo']>;
};

// Batch descriptions precede every write. Keep the inverse this redo described
// from the live row, then replace the history entry's first-run snapshot once
// the removal commits, so the next undo restores what this redo removed.
const pendingRedoInverseCaptures = new WeakMap<object, PendingRedoInverseCapture>();

// Batch descriptions precede every write. Keep the admitted inverse object,
// then fill it from the live post-prefix stores right before `removeTrack` runs.
const pendingInverseCaptures = new WeakMap<object, RestoreTrackAction>();

function currentStateMatches(action: RemoveTrackAction, context?: HandlerValidationContext): boolean {
    const currentTrack = readPlannedDisplayTrack(action.payload.trackId, context);
    const hasStateGuard =
        action.payload.expectedKind !== undefined ||
        action.payload.expectedMuted !== undefined ||
        action.payload.expectedClipIds !== undefined ||
        action.payload.expectedAlternativeClipIds !== undefined ||
        action.payload.expectedVcaGroupId !== undefined ||
        action.payload.expectedVcaMembershipGroupIds !== undefined;
    if (!currentTrack) {
        return !hasStateGuard;
    }
    // The master track is the project's one output bus; it is never removable.
    if (currentTrack.kind === 'master') {
        return false;
    }
    if (action.payload.expectedKind !== undefined && currentTrack.kind !== action.payload.expectedKind) {
        return false;
    }
    if (action.payload.expectedMuted !== undefined && currentTrack.muted !== action.payload.expectedMuted) {
        return false;
    }
    if (action.payload.expectedClipIds !== undefined) {
        const currentClipIds = currentTrack.clips.map((clip) => clip.id);
        if (
            currentClipIds.length !== action.payload.expectedClipIds.length ||
            currentClipIds.some((clipId, index) => clipId !== action.payload.expectedClipIds?.[index])
        ) {
            return false;
        }
    }
    if (action.payload.expectedAlternativeClipIds !== undefined) {
        const currentAlternativeClipIds = currentTrack.alternatives.flatMap((alternative) =>
            getAlternativeClips(currentTrack, alternative).map((clip) => clip.id)
        );
        if (
            currentAlternativeClipIds.length !== action.payload.expectedAlternativeClipIds.length ||
            currentAlternativeClipIds.some(
                (clipId, index) => clipId !== action.payload.expectedAlternativeClipIds?.[index]
            )
        ) {
            return false;
        }
    }
    if (
        action.payload.expectedVcaGroupId !== undefined &&
        (currentTrack.vcaGroupId ?? null) !== action.payload.expectedVcaGroupId
    ) {
        return false;
    }
    if (action.payload.expectedVcaMembershipGroupIds !== undefined) {
        const currentVcaMembershipGroupIds = getVcaGroupsState()
            .filter((group) => group.trackIds.includes(action.payload.trackId))
            .map((group) => group.id)
            .sort();
        const expectedVcaMembershipGroupIds = [...action.payload.expectedVcaMembershipGroupIds].sort();
        if (
            currentVcaMembershipGroupIds.length !== expectedVcaMembershipGroupIds.length ||
            currentVcaMembershipGroupIds.some((groupId, index) => groupId !== expectedVcaMembershipGroupIds[index])
        ) {
            return false;
        }
    }
    return true;
}

/** Puts the sends an earlier removal took back among the ones that stayed, in their captured order. */
function restoreRemovedSends(
    sends: Track['sends'],
    capturedSends: Track['sends'],
    removedIds: ReadonlySet<string>
): void {
    const capturedOrder = capturedSends.map((send) => send.busId);
    for (const send of capturedSends) {
        const currentOrder = sends.map((existing) => existing.busId);
        if (!removedIds.has(send.busId) || currentOrder.includes(send.busId)) {
            continue;
        }
        const insertionIndex = resolveCapturedInsertionIndex(currentOrder, send.busId, capturedOrder);
        sends.splice(insertionIndex, 0, structuredClone(send));
    }
}

/** The track just before an earlier removal took its routing, unless the batch has re-routed it since. */
function readStateBeforeSiblingRemoval(options: {
    readonly trackId: string;
    readonly removeIndex: number;
    readonly context: HandlerValidationContext;
}): Track | undefined {
    const { trackId, removeIndex, context } = options;
    const laterStart = removeIndex + 1;
    const hasEffectiveRoutingEdit = context.actions.slice(laterStart, context.actionIndex).some((action, offset) => {
        if (!isRoutingEditTargetingTrack(action, trackId)) {
            return false;
        }
        const stepIndex = laterStart + offset;
        const before = getPlannedTrackState({ ...context, actionIndex: stepIndex }, trackId);
        const after = getPlannedTrackState({ ...context, actionIndex: stepIndex + 1 }, trackId);
        if (!before || !after) {
            return true;
        }
        return before.outputId !== after.outputId || !valuesEqual(before.sends, after.sends);
    });
    if (hasEffectiveRoutingEdit) {
        return undefined;
    }
    return getPlannedTrackState({ ...context, actionIndex: removeIndex }, trackId) ?? undefined;
}

function preservePriorRemovedRouting(projectedTrack: Track, trackId: string, context: HandlerValidationContext): Track {
    const next = structuredClone(projectedTrack);
    const priorActions = context.actions.slice(0, context.actionIndex);
    const activeRemovedIds = collectActivePriorRemovedTrackIds(priorActions);
    const siblingRemovals: { removedId: string; stateBeforeRemoval: Track }[] = [];
    for (const [removeIndex, prior] of priorActions.entries()) {
        if (
            prior.type !== 'removeTrack' ||
            prior.payload.trackId === trackId ||
            !activeRemovedIds.has(prior.payload.trackId)
        ) {
            continue;
        }
        const stateBeforeRemoval = readStateBeforeSiblingRemoval({ trackId, removeIndex, context });
        if (stateBeforeRemoval) {
            siblingRemovals.push({ removedId: prior.payload.trackId, stateBeforeRemoval });
        }
    }
    // The first removal to take the output holds the one the track had before the batch.
    const outputRemoval = siblingRemovals.find(
        ({ removedId, stateBeforeRemoval }) => stateBeforeRemoval.outputId === removedId
    );
    if (outputRemoval) {
        next.outputId = outputRemoval.removedId;
    }
    // Newest first: each earlier state still lists every send taken after it, so those anchor it.
    for (const { removedId, stateBeforeRemoval } of siblingRemovals.toReversed()) {
        restoreRemovedSends(next.sends, stateBeforeRemoval.sends, new Set([removedId]));
    }
    return next;
}

/**
 * A redo describes a fresh snapshot from the row it removes. Stage that snapshot
 * before the removal writes, so the Command commit boundary replaces the entry's
 * first-run snapshot only once the redo's own publication is proved.
 */
function stageRedoInverseCapture(action: RemoveTrackAction, context: HandlerValidationContext | undefined): void {
    const pendingRedo = pendingRedoInverseCaptures.get(action);
    pendingRedoInverseCaptures.delete(action);
    if (pendingRedo?.recordedRedo.isCurrent() && context?.replaysRecordedHistory === true) {
        commitRedoInverseCapture({
            phase: 'stage',
            action,
            inverseAction: pendingRedo.inverseAction,
            publicationAuthority: {
                captureIdentity: captureProjectIdentity,
                captureWitness: captureDurableDocumentWitness,
                captureOwnedPublication: captureClipReplayPublication,
            },
        });
    }
}

/**
 * A grouped history entry carries every sibling removal's index in its inverse.
 * A refreshed inverse keeps that metadata, re-read from the live row order the
 * fresh snapshot's own `trackIndex` came from.
 */
function refreshBatchRestoreTrackIndexes(
    batchRestoreTracks: NonNullable<RestoreTrackAction['payload']['batchRestoreTracks']>
): NonNullable<RestoreTrackAction['payload']['batchRestoreTracks']> {
    const tracks = getTrackStoreState()?.tracks ?? [];
    return batchRestoreTracks.map((entry) => {
        const trackIndex = tracks.findIndex((track) => track.id === entry.trackId);
        return trackIndex >= 0 ? { trackId: entry.trackId, trackIndex } : entry;
    });
}

function recordedRestoreInverse(
    action: RemoveTrackAction,
    context: HandlerValidationContext | undefined
): RestoreTrackAction | undefined {
    const inverse = context?.recordedRedo?.inverseAction;
    if (inverse?.type !== 'restoreTrack' || inverse.payload.trackId !== action.payload.trackId) {
        return undefined;
    }
    return inverse;
}

function refreshedRestorePayload(
    snapshot: TrackRemovalSnapshot,
    recordedRestore: RestoreTrackAction | undefined
): RestoreTrackAction['payload'] {
    const batchRestoreTracks = recordedRestore?.payload.batchRestoreTracks;
    if (batchRestoreTracks === undefined) {
        return snapshot;
    }
    return { ...snapshot, batchRestoreTracks: refreshBatchRestoreTrackIndexes(batchRestoreTracks) };
}

/**
 * The track and its surviving routing patches are projected as the earlier actions
 * of the batch leave them, so isolated previews and compensation checks see the
 * post-prefix clip gains, sends, outputs, display state, and routing patches,
 * while preserving pre-removal routing to sibling tracks removed earlier in the batch.
 */
function withBatchStateOfSnapshot(
    snapshot: TrackRemovalSnapshot,
    context: HandlerValidationContext | undefined
): TrackRemovalSnapshot {
    if (!context || context.actionIndex <= 0) {
        return snapshot;
    }
    const plannedTrack = getPlannedTrackState(context, snapshot.trackId);
    if (!plannedTrack) {
        return snapshot;
    }
    const remainingTracks = collectPlannedRemainingTracks({
        context,
        excludedTrackIds: new Set([snapshot.trackId]),
        resolvePlannedTrack: getPlannedTrackState,
    });
    const routingPatches = buildRoutingPatchesForRemoval({
        removedTrackId: snapshot.trackId,
        removedOutputId: plannedTrack.outputId,
        remainingTracks,
    });
    return {
        ...snapshot,
        trackSnapshot: preservePriorRemovedRouting(plannedTrack, snapshot.trackId, context),
        trackName: plannedTrack.name,
        trackKind: plannedTrack.kind,
        trackGain: plannedTrack.gain,
        trackParentId: plannedTrack.parentId,
        routingPatches,
    };
}

function buildPlannedTrackRemovalSnapshot(
    trackId: string,
    context: HandlerValidationContext
): TrackRemovalSnapshot | null {
    const plannedTrack = getPlannedTrackState(context, trackId);
    if (!plannedTrack) {
        return null;
    }
    const priorRestore = context.actions
        .slice(0, context.actionIndex)
        .findLast(
            (action): action is RestoreTrackAction =>
                action.type === 'restoreTrack' && action.payload.trackId === trackId
        );
    const trackIndex = priorRestore?.payload.trackIndex ?? getTrackStoreState()?.tracks.length ?? 0;
    let baseSnapshot: TrackRemovalSnapshot;
    if (priorRestore) {
        baseSnapshot = {
            ...structuredClone(priorRestore.payload),
            trackIndex,
            routingPatches: [],
        };
    } else {
        baseSnapshot = {
            trackId: plannedTrack.id,
            trackSnapshot: structuredClone(plannedTrack),
            trackName: plannedTrack.name,
            trackKind: plannedTrack.kind,
            trackGain: plannedTrack.gain,
            trackParentId: plannedTrack.parentId,
            trackIndex,
            wasSelected: false,
            routingPatches: [],
            automationLaneSnapshots: [],
            clipSatellites: [],
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            takeLaneSnapshots: [],
            sidechainRouteSnapshots: [],
            ownedModulatorSnapshots: [],
            incomingModulationMappingSnapshots: [],
        };
    }
    return withBatchStateOfSnapshot(baseSnapshot, context);
}

function collectActivePriorRemovedTrackIds(priorActions: readonly AppAction[]): Set<string> {
    const removedIds = new Set<string>();
    for (const prior of priorActions) {
        if (prior.type === 'removeTrack') {
            removedIds.add(prior.payload.trackId);
            continue;
        }
        const createdId = readCreatedTrackIdFromAction(prior);
        if (createdId !== undefined) {
            removedIds.delete(createdId);
        }
    }
    return removedIds;
}

function mergePreservedRoutingOntoActualSnapshot(
    actualSnapshot: TrackRemovalSnapshot,
    pendingPayload: TrackRemovalSnapshot,
    priorRemovedIds: ReadonlySet<string>
): void {
    const actualTrack = decodeTrackSnapshot(actualSnapshot.trackSnapshot);
    const pendingTrack = decodeTrackSnapshot(pendingPayload.trackSnapshot);
    if (!actualTrack || !pendingTrack) {
        return;
    }
    if (priorRemovedIds.has(pendingTrack.outputId)) {
        actualTrack.outputId = pendingTrack.outputId;
    }
    restoreRemovedSends(actualTrack.sends, pendingTrack.sends, priorRemovedIds);
    actualSnapshot.trackSnapshot = actualTrack;
}

function finalizePendingInverseCapture(action: RemoveTrackAction, context: HandlerValidationContext | undefined): void {
    const pendingInverse = pendingInverseCaptures.get(action);
    pendingInverseCaptures.delete(action);
    if (!pendingInverse) {
        return;
    }
    const actualSnapshot = captureTrackRemovalSnapshot(action.payload.trackId);
    if (!actualSnapshot) {
        return;
    }
    const priorActions = context ? context.actions.slice(0, context.actionIndex) : [];
    const priorRemovedIds = collectActivePriorRemovedTrackIds(priorActions);
    if (priorRemovedIds.size > 0) {
        const createdInPriorBatch = priorActions.some(
            (prior) => readCreatedTrackIdFromAction(prior) === action.payload.trackId
        );
        if (!createdInPriorBatch) {
            actualSnapshot.trackIndex = pendingInverse.payload.trackIndex;
        }
        mergePreservedRoutingOntoActualSnapshot(actualSnapshot, pendingInverse.payload, priorRemovedIds);
    }
    const batchRestoreTracks = pendingInverse.payload.batchRestoreTracks;
    pendingInverse.payload =
        batchRestoreTracks === undefined ? actualSnapshot : { ...actualSnapshot, batchRestoreTracks };
}

export const handleRemoveTrack = createHandler<'removeTrack'>({
    validate: (action, context) => currentStateMatches(action, context),
    execute: (action, context) => {
        if (!currentStateMatches(action)) {
            pendingInverseCaptures.delete(action);
            return { status: 'conflict' };
        }
        // A redo replays this removal under the entry's id with the first run's restore
        // snapshot; a save since the undo moved the plugin state past it.
        const removedTrack = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId);
        if (removedTrack && context?.undoEntryId !== undefined) {
            recordDiscardedPluginStates(context.undoEntryId, [removedTrack]);
        }
        finalizePendingInverseCapture(action, context);
        stageRedoInverseCapture(action, context);
        const runtimeAuthority = captureTrackRemovalRuntimeAuthority();
        const result = removeTrack(action.payload.trackId, {
            deferRuntimeEffects: true,
            suppressRemovedEvent: true,
        });
        if (!result.removed) {
            return { status: 'no-write' };
        }
        const finalizeModulationRemoval = removeTrackModulationReferences({
            trackId: action.payload.trackId,
            deferRuntimeEffects: true,
        });
        return {
            status: 'written',
            afterCommit: () =>
                runAllAsyncEffects(
                    [
                        runtimeAuthority.guardAbsent(action.payload.trackId, result.finalizeRuntimeRemoval),
                        finalizeModulationRemoval.afterCommit,
                        runtimeAuthority.guardAbsent(action.payload.trackId, () =>
                            publishTrackRemoved({ trackId: action.payload.trackId })
                        ),
                    ].map((effect) => runtimeAuthority.guard<void | Promise<void>>(effect))
                ),
            afterAmbiguousCommit: async () => {
                if (!runtimeAuthority.isCurrent()) {
                    return;
                }
                const committedTrack = getTrackStoreState()?.tracks.find(
                    (candidate) => candidate.id === action.payload.trackId
                );
                const effects: Array<() => void | Promise<void>> = [
                    finalizeModulationRemoval.afterAmbiguousCommit,
                    () => wireSidechainRoutes(),
                ];
                if (committedTrack) {
                    effects.unshift(() => {
                        projectTrackToLiveStrip({
                            trackId: committedTrack.id,
                            activateDormantExternalPlugins: true,
                        });
                    });
                } else {
                    effects.unshift(
                        runtimeAuthority.guardAbsent(action.payload.trackId, result.finalizeRuntimeRemoval),
                        runtimeAuthority.guardAbsent(action.payload.trackId, () =>
                            publishTrackRemoved({ trackId: action.payload.trackId })
                        )
                    );
                }
                try {
                    await runAllAsyncEffects(effects.map(runtimeAuthority.guard));
                } catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    throw new Error(`Track runtime reconciliation failed; manual repair required: ${reason}`, {
                        cause: error,
                    });
                }
            },
            postCommitEffect: { kind: 'external-effect', remediation: 'manual-repair' },
        };
    },
    describe: (alpha, context) => {
        // Snapshot everything that removeTrack will delete, so the inverse
        // action (`restoreTrack`) can replay it. Runs pre-execute.
        const liveSnapshot = captureTrackRemovalSnapshot(alpha.payload.trackId, context);
        let snapshot: TrackRemovalSnapshot | null = null;
        if (liveSnapshot) {
            snapshot = withBatchStateOfSnapshot(liveSnapshot, context);
        } else if (context && context.actionIndex > 0) {
            snapshot = buildPlannedTrackRemovalSnapshot(alpha.payload.trackId, context);
        }
        if (!snapshot) {
            return { label: 'Remove track' };
        }
        const recordedRedo = context?.recordedRedo;
        const recordedRestore = recordedRestoreInverse(alpha, context);
        const inverseAction: RestoreTrackAction = {
            type: 'restoreTrack',
            payload: refreshedRestorePayload(snapshot, recordedRestore),
        };
        pendingInverseCaptures.set(alpha, inverseAction);
        if (recordedRedo !== undefined && recordedRestore !== undefined && recordedRedo.isCurrent()) {
            pendingRedoInverseCaptures.set(alpha, { inverseAction, recordedRedo });
        }
        return {
            label: `Remove track "${snapshot.trackName}"`,
            inverseAction,
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
