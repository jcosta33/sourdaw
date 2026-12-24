import {
    getTrackStrip,
    rearmCommittedTrackInputMonitoring,
    setTrackVcaMultiplier as engineSetTrackVcaMultiplier,
} from '#/modules/AudioEngine/useCases';
import { restoreAutomationLanes, restoreTrackModulationReferences } from '#/modules/Automation/useCases';
import { restoreMidiClipData } from '#/modules/MIDI/useCases';
import { ensureBusStrip, restoreSidechainRoutes, wireSidechainRoutes } from '#/modules/Routing/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { resolveCapturedInsertionIndex } from '#/utils/resolveCapturedInsertionIndex';
import { runAllAsyncEffects } from '#/utils/runEffects';

import { getHeldClips } from '../../models/TrackAlternativeClips';
import { writeClipSatelliteEntry } from '../../stores/clipSatelliteState';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { type Track } from '../../stores/trackStore';
import { buildRestoredTracks } from '../../useCases/buildRestoredTracks';
import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { insertTakeLane } from '../../useCases/comping/insertTakeLane';
import { decodeRestoredTrackRows } from '../../useCases/decodeRestoredTrackRows';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { projectTrackToLiveStrip } from '../../useCases/projectTrackToLiveStrip';
import { readCreatedTrackIdFromAction } from '../../useCases/readCreatedTrackIdFromAction';
import { refreshToasterPadBindings } from '../../useCases/refreshToasterPadBindings';
import { restoreTrackMatchesState } from '../../useCases/restoreTrackMatchesState';
import { setTrackState } from '../../useCases/setTrackState';
import { applySoloLogic } from '../../useCases/toggleTrackState/applySoloLogic';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { forgetDiscardedPluginStates, overlayDiscardedPluginStates } from '../track/discardedPluginStateCarry';

import { isRestoreTrackSessionPayload } from './isRestoreTrackSessionPayload';

/**
 * Inverse-action handler for `removeTrack`. Replays snapshot data carried in the
 * action payload — does not compute state itself.
 *
 * `undoable: false` — invoked only by undo machinery; must not create new undo entries.
 */
export const handleRestoreTrack = createHandler<'restoreTrack'>({
    validateSessionActionArguments: isRestoreTrackSessionPayload,
    canReapplyAfterDivergence: () => true,
    // The removal this undoes recorded plugin state that may be newer than the snapshot.
    materializeCommandArguments: (action, context) => {
        if (context?.undoEntryId !== undefined) {
            overlayDiscardedPluginStates(context.undoEntryId, [action.payload]);
        }
    },
    validate: (action, context) => restoreStateMatches(action, context),
    execute: (alpha, context) => {
        const {
            trackKind,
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
            listOrder,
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
            restoreAutomationLanes(automationLaneSnapshots, listOrder?.automationLaneIds);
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
                const laneIds = takeLaneStore.value?.lanes.map(({ id }) => id) ?? [];
                insertTakeLane(lane, resolveCapturedInsertionIndex(laneIds, lane.id, listOrder?.takeLaneIds), {
                    preserveCliplessTakes: true,
                });
            }
        }

        restoreTrackModulationReferences({
            ownedModulators: ownedModulatorSnapshots,
            incomingMappings: incomingModulationMappingSnapshots,
            capturedModulatorOrder: listOrder?.modulatorIds,
        });
        const finalizeSidechainRestore = restoreSidechainRoutes(sidechainRouteSnapshots, {
            deferRuntimeEffect: true,
            capturedRouteOrder: listOrder?.sidechainRouteIds,
        });
        const undoEntryId = context?.undoEntryId;
        return {
            status: 'written',
            afterCommit: () => {
                if (undoEntryId !== undefined) {
                    forgetDiscardedPluginStates(undoEntryId);
                }
                const effects: Array<() => void | Promise<void>> = [
                    () => {
                        projectTrackToLiveStrip({
                            trackId: alpha.payload.trackId,
                            deferSidechainWiring: true,
                            activateDormantExternalPlugins: true,
                        });
                    },
                ];
                if (trackKind === 'bus') {
                    effects.push(() => {
                        if (getTrackStrip(alpha.payload.trackId) !== undefined) {
                            ensureBusStrip(alpha.payload.trackId);
                        }
                    });
                }
                if (restored.track.kind === 'vca') {
                    const multiplier = restored.track.disabled ? 1 : restored.track.gain;
                    for (const member of tracks) {
                        if (member.kind !== 'vca' && member.vcaGroupId === restored.track.id) {
                            effects.push(() => engineSetTrackVcaMultiplier(member.id, multiplier));
                        }
                    }
                    effects.push(() => applySoloLogic());
                }
                effects.push(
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
                const effects: Array<() => void | Promise<void>> = [
                    () => {
                        projectTrackToLiveStrip({
                            trackId: committedTrack.id,
                            deferSidechainWiring: true,
                            activateDormantExternalPlugins: true,
                        });
                    },
                ];
                if (committedTrack.kind === 'bus') {
                    effects.push(() => {
                        if (getTrackStrip(committedTrack.id) !== undefined) {
                            ensureBusStrip(committedTrack.id);
                        }
                    });
                }
                if (committedTrack.kind === 'vca') {
                    const multiplier = committedTrack.disabled ? 1 : committedTrack.gain;
                    for (const member of committedState.tracks) {
                        if (member.kind !== 'vca' && member.vcaGroupId === committedTrack.id) {
                            effects.push(() => engineSetTrackVcaMultiplier(member.id, multiplier));
                        }
                    }
                    effects.push(() => applySoloLogic());
                }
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

function addOccupiedClipForTrack(occupiedByTrack: Map<string, Set<string>>, trackId: string, clipId: string): void {
    let clips = occupiedByTrack.get(trackId);
    if (!clips) {
        clips = new Set<string>();
        occupiedByTrack.set(trackId, clips);
    }
    clips.add(clipId);
}

function removeOccupiedClipId(occupiedByTrack: Map<string, Set<string>>, clipId: string): void {
    for (const clips of occupiedByTrack.values()) {
        clips.delete(clipId);
    }
}

function addRestoredTrackOccupiedClips(
    action: Extract<AppAction, { type: 'restoreTrack' }>,
    occupiedByTrack: Map<string, Set<string>>
): void {
    const decoded = decodeRestoredTrackRows(action.payload);
    if (!decoded) {
        return;
    }
    for (const clipId of decoded.ownClipIds) {
        addOccupiedClipForTrack(occupiedByTrack, action.payload.trackId, clipId);
    }
}

function addRestoredClipOccupiedClips(
    action: Extract<AppAction, { type: 'restoreClip' }>,
    occupiedByTrack: Map<string, Set<string>>
): void {
    const clips = action.payload.ripplePlan?.removedClips ?? [{ id: action.payload.clipId }];
    for (const clip of clips) {
        addOccupiedClipForTrack(occupiedByTrack, action.payload.trackId, clip.id);
    }
}

function applyTrackPresencePrefixAction(
    prior: AppAction,
    presentTrackIds: Set<string>,
    occupiedByTrack: Map<string, Set<string>>
): boolean {
    if (prior.type === 'removeTrack' || prior.type === 'discardCreatedTrack') {
        presentTrackIds.delete(prior.payload.trackId);
        occupiedByTrack.delete(prior.payload.trackId);
        return true;
    }
    if (prior.type === 'removeAllTracks') {
        presentTrackIds.clear();
        occupiedByTrack.clear();
        return true;
    }
    if (prior.type === 'restoreTrack') {
        presentTrackIds.add(prior.payload.trackId);
        addRestoredTrackOccupiedClips(prior, occupiedByTrack);
        return true;
    }
    const createdId = readCreatedTrackIdFromAction(prior);
    if (createdId !== undefined) {
        presentTrackIds.add(createdId);
        return true;
    }
    return false;
}

function applyClipPresencePrefixAction(prior: AppAction, occupiedByTrack: Map<string, Set<string>>): void {
    if (prior.type === 'restoreClip') {
        addRestoredClipOccupiedClips(prior, occupiedByTrack);
        return;
    }
    if (prior.type === 'removeClip' || prior.type === 'discardDuplicatedClip' || prior.type === 'discardDrawnClip') {
        removeOccupiedClipId(occupiedByTrack, prior.payload.clipId);
        return;
    }
    if (prior.type === 'restoreClipSplitState') {
        if (!prior.payload.replacement.rightClip) {
            removeOccupiedClipId(occupiedByTrack, prior.payload.rightClipId);
            return;
        }
        addOccupiedClipForTrack(occupiedByTrack, prior.payload.replacement.trackId, prior.payload.rightClipId);
        return;
    }
    if (prior.type === 'addClip' && 'id' in prior.payload && typeof prior.payload.id === 'string') {
        addOccupiedClipForTrack(occupiedByTrack, prior.payload.trackId, prior.payload.id);
    }
}

function resolveRestorePrefixState(
    liveTracks: readonly Track[],
    context: HandlerValidationContext
): { presentTrackIds: ReadonlySet<string>; occupiedClipIds: ReadonlySet<string> } {
    const presentTrackIds = new Set<string>(liveTracks.map((track) => track.id));
    const occupiedByTrack = new Map<string, Set<string>>(
        liveTracks.map((track) => [track.id, new Set(getHeldClips(track).map((clip) => clip.id))])
    );
    for (const prior of context.actions.slice(0, context.actionIndex)) {
        if (!applyTrackPresencePrefixAction(prior, presentTrackIds, occupiedByTrack)) {
            applyClipPresencePrefixAction(prior, occupiedByTrack);
        }
    }
    const occupiedClipIds = new Set<string>();
    for (const clips of occupiedByTrack.values()) {
        for (const clipId of clips) {
            occupiedClipIds.add(clipId);
        }
    }
    return { presentTrackIds, occupiedClipIds };
}

/**
 * #3814 order sensitivity: a group's inverse batch replays newest-first, so a
 * `restoreTrack` whose `removeTrack` member committed LAST validates first,
 * against the live state that member's reconciliation produced — the plain
 * live read is then exact. A sibling CAN precede it when a later group member
 * edited a surviving track's routing or removed another track that was restored
 * earlier in the inverse batch: the preflight must read that sibling's planned
 * state, or a group the sequential execution would cleanly replay refuses here
 * on every retry, wedging the group. Siblings that do not touch the patched
 * track project it unchanged.
 */
function restoreStateMatches(
    action: Extract<AppAction, { type: 'restoreTrack' }>,
    context?: HandlerValidationContext
): boolean {
    const state = getTrackStoreState();
    const restored = decodeRestoredTrackRows(action.payload);
    if (!state || !restored) {
        return false;
    }
    if (!context) {
        return restoreTrackMatchesState({
            payload: action.payload,
            restored,
            tracks: state.tracks,
        });
    }
    const { presentTrackIds, occupiedClipIds } = resolveRestorePrefixState(state.tracks, context);
    return restoreTrackMatchesState({
        payload: action.payload,
        restored,
        tracks: state.tracks,
        presentTrackIds,
        occupiedClipIds,
        resolvePatchTargetRouting: (trackId) => getPlannedTrackState(context, trackId) ?? undefined,
        resolvePatchTargetVcaGroupId: (trackId) => {
            const planned = getPlannedTrackState(context, trackId);
            return planned ? (planned.vcaGroupId ?? null) : undefined;
        },
    });
}
