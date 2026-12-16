import { wireSidechainRoutes } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { isRoutingEditTargetingTrack } from '#/utils/isRoutingEditTargetingTrack';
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
import { getPlannedTrackState } from '../getPlannedTrackState';
import { collectPlannedRemainingTracks } from '../projectTrackThroughPriorBatchActions';

import { recordDiscardedPluginStates } from './discardedPluginStateCarry';
import { readPlannedDisplayTrack } from './readPlannedDisplayTrack';

type RemoveTrackAction = Extract<AppAction, { type: 'removeTrack' }>;
type RestoreTrackAction = Extract<AppAction, { type: 'restoreTrack' }>;
type TrackRemovalSnapshot = NonNullable<ReturnType<typeof captureTrackRemovalSnapshot>>;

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

function applyRemovedSiblingRouting(options: {
    readonly projectedTrack: Track;
    readonly trackId: string;
    readonly removedId: string;
    readonly removeIndex: number;
    readonly context: HandlerValidationContext;
    readonly preserveOutput: boolean;
}): boolean {
    const { projectedTrack, trackId, removedId, removeIndex, context, preserveOutput } = options;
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
        return false;
    }
    const stateBeforeRemoval = getPlannedTrackState({ ...context, actionIndex: removeIndex }, trackId);
    if (!stateBeforeRemoval) {
        return false;
    }
    let preservedOutput = false;
    if (preserveOutput && stateBeforeRemoval.outputId === removedId) {
        projectedTrack.outputId = removedId;
        preservedOutput = true;
    }
    for (const send of stateBeforeRemoval.sends) {
        if (send.busId === removedId && !projectedTrack.sends.some((existing) => existing.busId === removedId)) {
            projectedTrack.sends.push(structuredClone(send));
        }
    }
    return preservedOutput;
}

function preservePriorRemovedRouting(projectedTrack: Track, trackId: string, context: HandlerValidationContext): Track {
    const next = structuredClone(projectedTrack);
    const priorActions = context.actions.slice(0, context.actionIndex);
    const activeRemovedIds = collectActivePriorRemovedTrackIds(priorActions);
    let outputRestoredFromRemovedTrack = false;
    for (const [removeIndex, prior] of priorActions.entries()) {
        if (
            prior.type !== 'removeTrack' ||
            prior.payload.trackId === trackId ||
            !activeRemovedIds.has(prior.payload.trackId)
        ) {
            continue;
        }
        if (
            applyRemovedSiblingRouting({
                projectedTrack: next,
                trackId,
                removedId: prior.payload.trackId,
                removeIndex,
                context,
                preserveOutput: !outputRestoredFromRemovedTrack,
            })
        ) {
            outputRestoredFromRemovedTrack = true;
        }
    }
    return next;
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
    for (const send of pendingTrack.sends) {
        if (priorRemovedIds.has(send.busId) && !actualTrack.sends.some((existing) => existing.busId === send.busId)) {
            actualTrack.sends.push(structuredClone(send));
        }
    }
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
    pendingInverse.payload = actualSnapshot;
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
        const inverseAction: RestoreTrackAction = {
            type: 'restoreTrack',
            payload: snapshot,
        };
        pendingInverseCaptures.set(alpha, inverseAction);
        return {
            label: `Remove track "${snapshot.trackName}"`,
            inverseAction,
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
