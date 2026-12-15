import { rearmCommittedTrackInputMonitoring } from '#/modules/AudioEngine/useCases';
import { restoreAutomationLanes, restoreTrackModulationReferences } from '#/modules/Automation/useCases';
import { restoreMidiClipData } from '#/modules/MIDI/useCases';
import { ensureBusStrip, restoreSidechainRoutes, setBusGain, wireSidechainRoutes } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllAsyncEffects } from '#/utils/runEffects';

import { writeClipSatelliteEntry } from '../../stores/clipSatelliteState';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { type Track } from '../../stores/trackStore';
import { buildRestoredTracks } from '../../useCases/buildRestoredTracks';
import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { insertTakeLane } from '../../useCases/comping/insertTakeLane';
import { decodeRestoredTrackRows } from '../../useCases/decodeRestoredTrackRows';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { projectTrackToLiveStrip } from '../../useCases/projectTrackToLiveStrip';
import { refreshToasterPadBindings } from '../../useCases/refreshToasterPadBindings';
import { restoreTrackMatchesState, type RoutingState } from '../../useCases/restoreTrackMatchesState';
import { setTrackState } from '../../useCases/setTrackState';
import { projectTrackThroughPriorBatchActions } from '../projectTrackThroughPriorBatchActions';
import { forgetDiscardedPluginStates, overlayDiscardedPluginStates } from '../track/discardedPluginStateCarry';

/**
 * Inverse-action handler for `removeTrack`. Replays snapshot data carried in the
 * action payload — does not compute state itself.
 *
 * `undoable: false` — invoked only by undo machinery; must not create new undo entries.
 */
export const handleRestoreTrack = createHandler<'restoreTrack'>({
    canReapplyAfterDivergence: () => true,
    // The removal this undoes recorded the plugin state a save captured after the snapshot was taken.
    materializeCommandArguments: (action, context) => {
        if (context?.undoEntryId !== undefined) {
            overlayDiscardedPluginStates(context.undoEntryId, [action.payload]);
        }
    },
    validate: (action, context) => restoreStateMatches(action, context),
    execute: (alpha, context) => {
        const {
            trackKind,
            trackGain,
            trackParentId,
            wasSelected,
            routingPatches,
            automationLaneSnapshots,
            clipSatellites,
            midiNotesByClipId,
            midiCcByClipId,
            midiPitchBendByClipId,
            sidechainRouteSnapshots,
            ownedModulatorSnapshots,
            incomingModulationMappingSnapshots,
        } = alpha.payload;

        const state = getTrackStoreState();
        const restored = decodeRestoredTrackRows(alpha.payload);
        if (!state || !restored || !restoreStateMatches(alpha)) {
            return { status: 'conflict' };
        }
        const runtimeAuthority = captureTrackRemovalRuntimeAuthority();
        const tracks = buildRestoredTracks(state.tracks, alpha.payload, restored.track);
        let selectedTrackId = state.selectedTrackId;
        if (wasSelected && selectedTrackId === null) {
            selectedTrackId = alpha.payload.trackId;
        }
        setTrackState({
            ...state,
            tracks,
            selectedTrackId,
        });

        if (automationLaneSnapshots.length > 0) {
            restoreAutomationLanes(automationLaneSnapshots);
        }

        for (const entry of clipSatellites) {
            writeClipSatelliteEntry(entry);
        }

        const midiClipIds = new Set([
            ...Object.keys(midiNotesByClipId),
            ...Object.keys(midiCcByClipId),
            ...Object.keys(midiPitchBendByClipId),
        ]);
        for (const clipId of midiClipIds) {
            restoreMidiClipData({
                clipId,
                notesSnapshot: midiNotesByClipId[clipId] ?? null,
                controlChangeSnapshot: midiCcByClipId[clipId] ?? null,
                pitchBendSnapshot: midiPitchBendByClipId[clipId] ?? null,
            });
        }

        if (restored.takeLanes.length > 0) {
            // Merge each captured lane through the shared insert instead of
            // appending: a projection may have given the track a lane while it
            // was absent, and a second lane for one track is dead state that
            // `getTakeLaneForTrack` and the comp resolver never read (#4527).
            for (const lane of restored.takeLanes) {
                insertTakeLane(lane, takeLaneStore.value?.lanes.length ?? 0);
            }
        }

        restoreTrackModulationReferences({
            ownedModulators: ownedModulatorSnapshots,
            incomingMappings: incomingModulationMappingSnapshots,
        });
        const finalizeSidechainRestore = restoreSidechainRoutes(sidechainRouteSnapshots, {
            deferRuntimeEffect: true,
        });
        const undoEntryId = context?.undoEntryId;
        return {
            status: 'written',
            afterCommit: () => {
                if (undoEntryId !== undefined) {
                    forgetDiscardedPluginStates(undoEntryId);
                }
                const effects: Array<() => void | Promise<void>> = [];
                if (trackKind === 'bus') {
                    effects.push(
                        () => ensureBusStrip(alpha.payload.trackId),
                        () => setBusGain(alpha.payload.trackId, trackGain)
                    );
                }
                effects.push(
                    () => {
                        projectTrackToLiveStrip({
                            trackId: alpha.payload.trackId,
                            deferSidechainWiring: true,
                            activateDormantExternalPlugins: true,
                        });
                    },
                    ...routingPatches.map((patch) => () => {
                        projectTrackToLiveStrip({ trackId: patch.trackId, deferSidechainWiring: true });
                    }),
                    () => rearmCommittedTrackInputMonitoring(alpha.payload.trackId),
                    () => refreshToasterPadBindings(tracks, trackParentId),
                    finalizeSidechainRestore
                );
                return runAllAsyncEffects(effects.map(runtimeAuthority.guard));
            },
            afterAmbiguousCommit: async () => {
                if (!runtimeAuthority.isCurrent()) {
                    return;
                }
                const committedState = getTrackStoreState();
                const committedTrack = committedState?.tracks.find((track) => track.id === alpha.payload.trackId);
                if (!committedState || !committedTrack) {
                    runtimeAuthority.guard(() => wireSidechainRoutes())();
                    return;
                }
                const effects: Array<() => void | Promise<void>> = [];
                if (committedTrack.kind === 'bus') {
                    effects.push(
                        () => ensureBusStrip(committedTrack.id),
                        () => setBusGain(committedTrack.id, committedTrack.gain)
                    );
                }
                effects.push(() => {
                    projectTrackToLiveStrip({
                        trackId: committedTrack.id,
                        deferSidechainWiring: true,
                        activateDormantExternalPlugins: true,
                    });
                });
                for (const patch of routingPatches) {
                    if (committedState.tracks.some((track) => track.id === patch.trackId)) {
                        effects.push(() => {
                            projectTrackToLiveStrip({
                                trackId: patch.trackId,
                                deferSidechainWiring: true,
                            });
                        });
                    }
                }
                effects.push(
                    () => rearmCommittedTrackInputMonitoring(committedTrack.id),
                    () => refreshToasterPadBindings(committedState.tracks, committedTrack.parentId),
                    () => wireSidechainRoutes()
                );
                await runAllAsyncEffects(effects.map(runtimeAuthority.guard));
            },
        };
    },
    describe: () => ({ label: 'Restore track' }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});

/**
 * #3814 order sensitivity: a group's inverse batch replays newest-first, so a
 * `restoreTrack` whose `removeTrack` member committed LAST validates first,
 * against the live state that member's reconciliation produced — the plain
 * live read is then exact. A sibling CAN precede it when a later group member
 * edited a surviving track's routing (its own inverse — `setTrackOutput` is
 * self-inverse — runs before this restore): the preflight must read that
 * sibling's projected effect, or a group the sequential execution would
 * cleanly replay refuses here on every retry, wedging the group. Siblings
 * that do not touch the patched track project it unchanged.
 */
function projectedRoutingState(track: Track, context: HandlerValidationContext | undefined): RoutingState {
    if (!context) {
        return track;
    }
    return projectTrackThroughPriorBatchActions(track, context);
}

function restoreStateMatches(
    action: Extract<AppAction, { type: 'restoreTrack' }>,
    context?: HandlerValidationContext
): boolean {
    const state = getTrackStoreState();
    const restored = decodeRestoredTrackRows(action.payload);
    if (!state || !restored) {
        return false;
    }
    return restoreTrackMatchesState({
        payload: action.payload,
        restored,
        tracks: state.tracks,
        projectRoutingState: (track) => projectedRoutingState(track, context),
    });
}
