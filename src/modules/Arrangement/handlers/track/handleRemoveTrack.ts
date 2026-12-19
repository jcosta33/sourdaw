import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { wireSidechainRoutes } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';

import { getAlternativeClips } from '../../models/TrackAlternativeClips';
import { getVcaGroupsState } from '../../stores/vcaGroupStore';
import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { captureTrackRemovalSnapshot } from '../../useCases/captureTrackRemovalSnapshot';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { projectTrackToLiveStrip } from '../../useCases/projectTrackToLiveStrip';
import { publishTrackRemoved } from '../../useCases/publishTrackRemoved';
import { removeTrack } from '../../useCases/removeTrack';
import { removeTrackModulationReferences } from '../../useCases/removeTrackModulationReferences';
import { captureClipReplayPublication } from '../clip/captureClipReplayPublication';
import { projectTrackThroughPriorBatchActions } from '../projectTrackThroughPriorBatchActions';

import { recordDiscardedPluginStates } from './discardedPluginStateCarry';

type RemoveTrackAction = Extract<AppAction, { type: 'removeTrack' }>;
type RestoreTrackAction = Extract<AppAction, { type: 'restoreTrack' }>;
type PendingRedoInverseCapture = {
    readonly inverseAction: RestoreTrackAction;
    readonly recordedRedo: NonNullable<HandlerValidationContext['recordedRedo']>;
};

// Batch descriptions precede every write. Keep the inverse this redo described
// from the live row, then replace the history entry's first-run snapshot once
// the removal commits, so the next undo restores what this redo removed.
const pendingRedoInverseCaptures = new WeakMap<object, PendingRedoInverseCapture>();

function currentStateMatches(action: RemoveTrackAction): boolean {
    const currentTrack = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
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
    snapshot: NonNullable<ReturnType<typeof captureTrackRemovalSnapshot>>,
    context: HandlerValidationContext | undefined,
    recordedRestore: RestoreTrackAction | undefined
): RestoreTrackAction['payload'] {
    const payload = withDisplayStateOfBatch(snapshot, context);
    const batchRestoreTracks = recordedRestore?.payload.batchRestoreTracks;
    if (batchRestoreTracks === undefined) {
        return payload;
    }
    return { ...payload, batchRestoreTracks: refreshBatchRestoreTrackIndexes(batchRestoreTracks) };
}

/**
 * The track is restored as the earlier actions of its batch left its display state, activation and
 * notes, so a hide, fold, resize, disable or notes edit the batch made before the removal is not
 * undone by the restore and the inverse of that edit finds the state it guards.
 */
function withDisplayStateOfBatch(
    snapshot: NonNullable<ReturnType<typeof captureTrackRemovalSnapshot>>,
    context: HandlerValidationContext | undefined
): NonNullable<ReturnType<typeof captureTrackRemovalSnapshot>> {
    const live = getTrackStoreState()?.tracks.find((track) => track.id === snapshot.trackSnapshot.id);
    if (!context || !live) {
        return snapshot;
    }
    const { hidden, collapsed, height, disabled, notes } = projectTrackThroughPriorBatchActions(live, context);
    const trackSnapshot = { ...snapshot.trackSnapshot, hidden, collapsed, height, disabled, notes };
    return { ...snapshot, trackSnapshot };
}

export const handleRemoveTrack = createHandler<'removeTrack'>({
    validate: (action) => currentStateMatches(action),
    execute: (action, context) => {
        if (!currentStateMatches(action)) {
            return { status: 'conflict' };
        }
        // A redo replays this removal under the entry's id with the first run's restore
        // snapshot; a save since the undo moved the plugin state past it.
        const removedTrack = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId);
        if (removedTrack && context?.undoEntryId !== undefined) {
            recordDiscardedPluginStates(context.undoEntryId, [removedTrack]);
        }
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
        const snapshot = captureTrackRemovalSnapshot(alpha.payload.trackId, context);
        if (!snapshot) {
            return { label: 'Remove track' };
        }
        const recordedRedo = context?.recordedRedo;
        const recordedRestore = recordedRestoreInverse(alpha, context);
        const inverseAction: RestoreTrackAction = {
            type: 'restoreTrack',
            payload: refreshedRestorePayload(snapshot, context, recordedRestore),
        };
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
