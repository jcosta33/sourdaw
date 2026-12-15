import { wireSidechainRoutes } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';

import { type Track } from '../../models/Track';
import { getAlternativeClips } from '../../models/TrackAlternativeClips';
import { buildRoutingPatchesForRemoval } from '../../services/buildRoutingPatchesForRemoval';
import { getVcaGroupsState } from '../../stores/vcaGroupStore';
import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { captureTrackRemovalSnapshot } from '../../useCases/captureTrackRemovalSnapshot';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { projectTrackToLiveStrip } from '../../useCases/projectTrackToLiveStrip';
import { publishTrackRemoved } from '../../useCases/publishTrackRemoved';
import { removeTrack } from '../../useCases/removeTrack';
import { removeTrackModulationReferences } from '../../useCases/removeTrackModulationReferences';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { collectCandidateTrackIdFromAction } from '../projectTrackThroughPriorBatchActions';

import { recordDiscardedPluginStates } from './discardedPluginStateCarry';

type RemoveTrackAction = Extract<AppAction, { type: 'removeTrack' }>;
type RestoreTrackAction = Extract<AppAction, { type: 'restoreTrack' }>;
type TrackRemovalSnapshot = NonNullable<ReturnType<typeof captureTrackRemovalSnapshot>>;

// Batch descriptions precede every write. Keep the admitted inverse object,
// then fill it from the live post-prefix stores right before `removeTrack` runs.
const pendingInverseCaptures = new WeakMap<object, RestoreTrackAction>();

function resolveCurrentTrack(trackId: string, context?: HandlerValidationContext) {
    if (context) {
        return getPlannedTrackState(context, trackId);
    }
    return getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
}

function currentStateMatches(action: RemoveTrackAction, context?: HandlerValidationContext): boolean {
    const currentTrack = resolveCurrentTrack(action.payload.trackId, context);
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

function collectPlannedRemainingTracks(context: HandlerValidationContext, excludedTrackId: string): Track[] {
    const liveTracks = getTrackStoreState()?.tracks ?? [];
    const candidateIds = new Set<string>(liveTracks.map((track) => track.id));
    for (const prior of context.actions.slice(0, context.actionIndex)) {
        const createdId = collectCandidateTrackIdFromAction(prior);
        if (createdId !== undefined) {
            candidateIds.add(createdId);
        }
    }
    const remainingTracks: Track[] = [];
    for (const candidateId of candidateIds) {
        if (candidateId === excludedTrackId) {
            continue;
        }
        const candidate = getPlannedTrackState(context, candidateId);
        if (candidate !== null) {
            remainingTracks.push(candidate);
        }
    }
    return remainingTracks;
}

/**
 * The track and its surviving routing patches are projected as the earlier actions
 * of the batch leave them, so isolated previews and compensation checks see the
 * post-prefix clip gains, sends, outputs, display state, and routing patches.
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
    const remainingTracks = collectPlannedRemainingTracks(context, snapshot.trackId);
    const routingPatches = buildRoutingPatchesForRemoval({
        removedTrackId: snapshot.trackId,
        removedOutputId: plannedTrack.outputId,
        remainingTracks,
    });
    return {
        ...snapshot,
        trackSnapshot: structuredClone(plannedTrack),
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
    const priorRestore = [...context.actions.slice(0, context.actionIndex)]
        .reverse()
        .find(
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
        const pendingInverse = pendingInverseCaptures.get(action);
        pendingInverseCaptures.delete(action);
        if (pendingInverse) {
            const actualSnapshot = captureTrackRemovalSnapshot(action.payload.trackId);
            if (actualSnapshot) {
                pendingInverse.payload = actualSnapshot;
            }
        }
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
