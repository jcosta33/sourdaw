import { inject } from '#/infra/di/inject';
import {
    getTrackStrip,
    hostsPadOutputs,
    removeBusStrip,
    removeTrackStrip,
    setTrackOutput,
    setTrackVcaMultiplier as engineSetTrackVcaMultiplier,
    stopTrackInputMonitoring,
} from '#/modules/AudioEngine/useCases';
import { removeAutomationLanesForTrack } from '#/modules/Automation/useCases';
import { removeMidiClipData } from '#/modules/MIDI/useCases';
import { getAllSidechainRoutes, removeSidechainRoute } from '#/modules/Routing/useCases';
import { runAllAsyncEffects, runAllEffects } from '#/utils/runEffects';

import { type Track } from '../models/Track';
import { getHeldClips } from '../models/TrackAlternativeClips';
import { getTrackById } from '../repositories/track/getTrackById';
import { getTrackState, type TrackState } from '../repositories/track/getTrackState';
import { setTrackState } from '../repositories/track/setTrackState';
import { reconcileRoutingAfterRemoval } from '../services/reconcileRoutingAfterRemoval';
import { takeLaneStore } from '../stores/takeLaneStore';
import { shouldCreateLiveTrackStrip } from '../stores/trackEligibility';

import { ArrangementEventBus } from './arrangementEventBus';
import { captureTrackRemovalRuntimeAuthority } from './captureTrackRemovalRuntimeAuthority';
import { removeClipSatelliteData } from './clip/removeClipSatelliteData';
import { collectHostedPluginInstances } from './device/collectHostedPluginInstances';
import { unloadDiscardedHostedPlugins } from './device/unloadDiscardedHostedPlugins';
import { finalizeCommittedTrackRuntimeRemoval } from './finalizeCommittedTrackRuntimeRemoval';
import { refreshToasterPadBindings } from './refreshToasterPadBindings';
import { applySoloLogic } from './toggleTrackState/applySoloLogic';
import { trackLoopOwnership } from './trackLoopOwnership';

type RemoveTrackOptions = {
    deferRuntimeEffects?: boolean;
    suppressRemovedEvent?: boolean;
};

type RemoveTrackResult =
    | { removed: false }
    | {
          removed: true;
          finalizeRuntimeRemoval: () => Promise<void>;
      };

type StageTrackAndLoopRemovalInput = {
    state: TrackState;
    removedTrack: Track;
    trackId: string;
    removedOutputId: string | undefined;
    loopOwnership: ReturnType<typeof trackLoopOwnership.readForTrack>;
};

function stageTrackAndLoopRemoval({
    state,
    removedTrack,
    trackId,
    removedOutputId,
    loopOwnership,
}: StageTrackAndLoopRemovalInput) {
    // FX-6: dropping the row is not enough. Any surviving track that
    // routed its output here, or held a send to it, would keep a
    // reference no track answers to — and the engine resolves a dead id
    // by silently falling back to master. Resolve both in the same store
    // write so project truth is never observable in the dangling state.
    const survivors = state.tracks.filter((track) => track.id !== trackId);
    const { tracks: routedTracks, repointedOutputs } = reconcileRoutingAfterRemoval({
        removedTrackId: trackId,
        removedOutputId,
        remainingTracks: survivors,
    });
    const { tracks, formerMemberIds } = detachRemovedVcaMembers(removedTrack, routedTracks);
    setTrackState({
        ...state,
        tracks,
        selectedTrackId: state.selectedTrackId === trackId ? null : state.selectedTrackId,
    });

    return { tracks, repointedOutputs, formerMemberIds, finalizeLoopRemoval: loopOwnership?.stageRemove(trackId) };
}

// One run at a time and one success only, so the hosted plugins are never released twice. A failed
// run is forgotten so the post-commit reconcile runs every effect again; each one converges when its
// target is already gone.
function settleOnce(run: () => Promise<void>, isCurrent: () => boolean): () => Promise<void> {
    let pending: Promise<void> | null = null;
    return function settled(): Promise<void> {
        if (!isCurrent()) {
            return Promise.resolve();
        }
        if (pending) {
            return pending;
        }
        const attempt = run().catch((error: unknown) => {
            pending = null;
            throw error;
        });
        pending = attempt;
        return attempt;
    };
}

function removeTakeLanesOfTrack(trackId: string): void {
    const state = takeLaneStore.value;
    if (!state) {
        return;
    }
    const lanes = state.lanes.filter((lane) => lane.trackId !== trackId);
    // Writing an unchanged list would add the slot to a document that never had one.
    if (lanes.length !== state.lanes.length) {
        takeLaneStore.set({ lanes });
    }
}

function detachRemovedVcaMembers(
    removedTrack: Track,
    routedTracks: Track[]
): { tracks: Track[]; formerMemberIds: string[] } {
    if (removedTrack.kind !== 'vca') {
        return { tracks: routedTracks, formerMemberIds: [] };
    }
    const formerMemberIds: string[] = [];
    const tracks = routedTracks.map((candidate) => {
        if (candidate.vcaGroupId !== removedTrack.id) {
            return candidate;
        }
        formerMemberIds.push(candidate.id);
        return { ...candidate, vcaGroupId: null };
    });
    return { tracks, formerMemberIds };
}

function collectDeferredSidechainRemovals(trackId: string): Array<() => void> {
    const deferred: Array<() => void> = [];
    for (const route of getAllSidechainRoutes()) {
        if (route.sourceTrackId !== trackId && route.targetTrackId !== trackId) {
            continue;
        }
        const deferredRuntimeEffect = removeSidechainRoute(route.id, { deferRuntimeEffect: true });
        if (deferredRuntimeEffect) {
            deferred.push(deferredRuntimeEffect);
        }
    }
    return deferred;
}

export const removeTrack = inject({ eventBus: ArrangementEventBus })(
    ({ eventBus }) =>
        function removeTrack(trackId: string, options: RemoveTrackOptions = {}): RemoveTrackResult {
            const state = getTrackState();
            if (!state) {
                return { removed: false };
            }

            const track = getTrackById(trackId);
            if (!track || track.kind === 'master') {
                return { removed: false };
            }
            const loopOwnership = trackLoopOwnership.readForTrack(trackId);
            const removedTrack = track;
            // Read before the row leaves the store: the instances are unreachable afterwards.
            const hostedInstances = collectHostedPluginInstances(track);
            const runtimeAuthority = captureTrackRemovalRuntimeAuthority();

            // The clips the track holds now. The active alternative's stored
            // copy is stale between switches and can still name a clip since
            // moved to another track, whose data must survive this removal.
            const clipIds = [...new Set(getHeldClips(track).map((clip) => clip.id))];

            const { tracks, repointedOutputs, formerMemberIds, finalizeLoopRemoval } = stageTrackAndLoopRemoval({
                state,
                removedTrack,
                trackId,
                removedOutputId: track.outputId,
                loopOwnership,
            });

            // Clean up automation lanes for this track.
            removeAutomationLanesForTrack(trackId);

            // Clean up MIDI data for the active and inactive alternative clips.
            removeMidiClipData(clipIds);

            // Clean up gain envelopes and warp states carried by this track's
            // clips — orphaned satellites survive under the retired clip id
            // and re-attach to whatever clip reuses it (ledger #2108).
            removeClipSatelliteData(clipIds);

            // Clean up take lanes for this track
            removeTakeLanesOfTrack(trackId);

            // Clean up sidechain routes referencing this track
            const deferredSidechainRuntimeEffects = collectDeferredSidechainRemovals(trackId);

            // Tear down the engine strips for this track. Without this the
            // BusNode/TrackNode survives in the live graph, still summing and
            // processing (a leaked node). Audio, MIDI, master, bus, and a folder
            // hosting Toaster own a TrackNode; a bus owns a BusNode on top. Tear
            // the TrackNode down first — it sweeps
            // routing keyed on this id as the source — then dispose the BusNode,
            // which sweeps sends targeting the bus. Both engine methods no-op
            // when the node is absent.
            async function runRuntimeRemoval(): Promise<void> {
                const effects: Array<() => void> = [...deferredSidechainRuntimeEffects];
                if (finalizeLoopRemoval) {
                    effects.push(finalizeLoopRemoval);
                }
                effects.push(() => stopTrackInputMonitoring(trackId));
                // A prior action in the same Undo batch (such as restorePresetDeviceChain)
                // may have emptied a folder's devices while its live TrackNode strip still exists.
                if (shouldCreateLiveTrackStrip(removedTrack, hostsPadOutputs) || getTrackStrip(trackId) !== undefined) {
                    effects.push(() => removeTrackStrip(trackId));
                }
                if (removedTrack.kind === 'bus') {
                    effects.push(() => removeBusStrip(trackId));
                }
                // FX-6: `removeTrackStrip` re-seats the engine's dependents on
                // `hw_out`, which bypasses master entirely and disagrees with the
                // destination project truth just inherited. Replay the reconciled
                // outputs so the live graph matches the store. This runs after the
                // teardown for the same reason the Toaster refresh below does — the
                // strip sweep would otherwise overwrite it.
                for (const repointed of repointedOutputs) {
                    effects.push(() => setTrackOutput(repointed.trackId, repointed.outputId));
                }
                effects.push(() => refreshToasterPadBindings(tracks, removedTrack.parentId));
                for (const memberId of formerMemberIds) {
                    effects.push(() => engineSetTrackVcaMultiplier(memberId, 1));
                }
                if (
                    removedTrack.kind === 'vca' &&
                    (formerMemberIds.length > 0 || removedTrack.muted || removedTrack.soloed)
                ) {
                    effects.push(() => applySoloLogic());
                }
                if (!options.suppressRemovedEvent) {
                    effects.push(() => {
                        void eventBus.emit('track.removed', { trackId });
                    });
                }
                // The engine and event effects run synchronously, as they always have; only the release of the
                // hosted plugins, which stripping the node leaves loaded, is awaited after them.
                await runAllAsyncEffects([
                    () => runAllEffects(effects.map((effect) => runtimeAuthority.guardAbsent(trackId, effect))),
                    runtimeAuthority.guardAbsent(trackId, () => unloadDiscardedHostedPlugins(hostedInstances)),
                ]);
            }
            const finalizeRuntimeRemoval = settleOnce(runRuntimeRemoval, runtimeAuthority.isCurrent);
            if (!options.deferRuntimeEffects) {
                finalizeCommittedTrackRuntimeRemoval(trackId, finalizeRuntimeRemoval, runtimeAuthority.isCurrent);
            }
            return { removed: true, finalizeRuntimeRemoval };
        }
);
