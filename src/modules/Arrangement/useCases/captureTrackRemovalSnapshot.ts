import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { getAllSidechainRoutes } from '#/modules/Routing/useCases';
import { type HandlerMaterializationContext } from '#/utils/handlerContract';

import { type RestoreTrackPayloadSnapshot } from '../events/arrangementTrackSnapshots';
import { projectsTakeLaneState } from '../models/ProjectsTakeLaneStateByActionType';
import { getHeldClips } from '../models/TrackAlternativeClips';
import { readClipSatelliteEntry } from '../stores/clipSatelliteState';
import { takeLaneStore } from '../stores/takeLaneStore';

import { buildRoutingPatchesForRemoval } from './buildRoutingPatchesForRemoval';
import { compRegionInterval } from './comping/compRegionInterval';
import { getTrackStoreState } from './getTrackStoreState';
import { trackLoopOwnership } from './trackLoopOwnership';

// Local structural shapes (docs/architecture/03-typescript-module.md
// §Model isolation across modules). These match the minimum
// guarantees of MIDI's store entries — used purely to produce inverse-action snapshots.
type MidiNoteEntry = { readonly id: string };
type MidiCcEntry = { readonly id: string };
type MidiPitchBendEntry = { readonly id: string };

function captureTakeLaneSnapshots(
    trackId: string,
    context?: HandlerMaterializationContext
): {
    takeLaneSnapshots: RestoreTrackPayloadSnapshot['takeLaneSnapshots'];
    takeLaneIds: readonly string[];
} {
    const state = takeLaneStore.value;
    if (!state) {
        const hasProjectedPrefix = context?.actions
            .slice(0, context.actionIndex)
            .some((action) => projectsTakeLaneState(action.type));
        if (hasProjectedPrefix) {
            throw new Error('Could not project prior take-lane actions for track removal snapshot');
        }
        return { takeLaneSnapshots: [], takeLaneIds: [] };
    }
    const projected = compRegionInterval.projectTakeLaneStateThroughMaterializedActionPrefix(state, context);
    if (!projected) {
        throw new Error('Could not project prior take-lane actions for track removal snapshot');
    }
    return {
        takeLaneSnapshots: structuredClone(projected.lanes.filter((lane) => lane.trackId === trackId)),
        takeLaneIds: projected.lanes.map((lane) => lane.id),
    };
}

function captureModulationSnapshots(
    trackId: string,
    modulators: NonNullable<typeof modulationStore.value>['modulators']
): Pick<RestoreTrackPayloadSnapshot, 'ownedModulatorSnapshots' | 'incomingModulationMappingSnapshots'> {
    const incomingMappings = modulators
        .filter((modulator) => modulator.trackId !== trackId)
        .flatMap((modulator) => {
            const targetOrder = modulator.mappings.map(({ targetTrackId, targetDeviceId, targetParamId }) => ({
                targetTrackId,
                targetDeviceId,
                targetParamId,
            }));
            return modulator.mappings
                .filter((mapping) => mapping.targetTrackId === trackId)
                .map((mapping) => ({ modulatorId: modulator.id, mapping, targetOrder }));
        });
    return {
        ownedModulatorSnapshots: structuredClone(modulators.filter((modulator) => modulator.trackId === trackId)),
        incomingModulationMappingSnapshots: structuredClone(incomingMappings),
    };
}

function attachVcaMemberPatches(
    snapshot: RestoreTrackPayloadSnapshot,
    track: { id: string; kind: string },
    remainingTracks: readonly { id: string; vcaGroupId: string | null }[]
): RestoreTrackPayloadSnapshot {
    if (track.kind !== 'vca') {
        return snapshot;
    }
    const vcaMemberPatches = remainingTracks
        .filter((candidate) => candidate.vcaGroupId === track.id)
        .map((candidate) => ({
            trackId: candidate.id,
            expectedVcaGroupId: null,
            replacementVcaGroupId: track.id,
        }));
    if (vcaMemberPatches.length > 0) {
        snapshot.vcaMemberPatches = vcaMemberPatches;
    }
    return snapshot;
}

function captureCommittedLoopSlots(trackId: string): Pick<RestoreTrackPayloadSnapshot, 'committedLoopSlots'> {
    const committedLoopSlots = trackLoopOwnership.readForTrack(trackId)?.snapshot(trackId) ?? [];
    return committedLoopSlots.length > 0 ? { committedLoopSlots: structuredClone(committedLoopSlots) } : {};
}

/**
 * Snapshot everything `removeTrack` deletes for one track, so the inverse action
 * (`restoreTrack`) can replay it. Must run pre-execute, before the track is removed.
 * Returns `null` when the track does not exist.
 */
export function captureTrackRemovalSnapshot(
    trackId: string,
    context?: HandlerMaterializationContext
): RestoreTrackPayloadSnapshot | null {
    const trackState = getTrackStoreState();
    const tracks = trackState?.tracks ?? [];
    const track = tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        return null;
    }

    const trackSnapshot = structuredClone(track);
    const remainingTracks = tracks.filter((candidate) => candidate.id !== trackId);
    const routingPatches = buildRoutingPatchesForRemoval({
        removedTrackId: trackId,
        removedOutputId: track.outputId,
        remainingTracks,
    });

    const autoState = automationStore.value;
    const autoLanes = autoState ? autoState.lanes.filter((lane) => lane.trackId === trackId) : [];
    const automationLaneSnapshots = structuredClone(autoLanes);

    const midiState = midiStore.value;
    // Keyed like `removeTrack`'s cleanup: only the clips the track holds now,
    // never a clip the active alternative's stale copy names after it moved.
    const clipIds = [...new Set(getHeldClips(track).map((clip) => clip.id))];
    const midiNotesByClipId: Record<string, readonly MidiNoteEntry[]> = {};
    const midiCcByClipId: Record<string, readonly MidiCcEntry[]> = {};
    const midiPitchBendByClipId: Record<string, readonly MidiPitchBendEntry[]> = {};
    if (midiState) {
        for (const cid of clipIds) {
            if (midiState.notesByClipId[cid]) {
                midiNotesByClipId[cid] = structuredClone(midiState.notesByClipId[cid]);
            }
            if (midiState.ccByClipId[cid]) {
                midiCcByClipId[cid] = structuredClone(midiState.ccByClipId[cid]);
            }
            if (midiState.pitchBendByClipId[cid]) {
                midiPitchBendByClipId[cid] = structuredClone(midiState.pitchBendByClipId[cid]);
            }
        }
    }

    // Gain envelopes and warp state hang off clip identity rather than the track, so
    // removal drops them silently unless they are carried here. Only clips that actually
    // hold satellite state are recorded.
    const clipSatellites = clipIds
        .map((clipId) => readClipSatelliteEntry(clipId))
        .filter((entry) => entry.gainEnvelope !== null || entry.warpState !== null);

    const { takeLaneSnapshots, takeLaneIds } = captureTakeLaneSnapshots(trackId, context);
    const sidechainRoutes = getAllSidechainRoutes();
    const sidechainRouteSnapshots = structuredClone(
        sidechainRoutes.filter((route) => route.sourceTrackId === trackId || route.targetTrackId === trackId)
    );
    const modulators = modulationStore.value?.modulators ?? [];

    return attachVcaMemberPatches(
        {
            trackId,
            trackSnapshot,
            ...captureCommittedLoopSlots(trackId),
            trackName: track.name,
            trackKind: track.kind,
            trackGain: track.gain,
            trackParentId: track.parentId,
            trackIndex: tracks.indexOf(track),
            wasSelected: trackState?.selectedTrackId === trackId,
            routingPatches,
            automationLaneSnapshots,
            clipSatellites,
            midiNotesByClipId,
            midiCcByClipId,
            midiPitchBendByClipId,
            takeLaneSnapshots,
            sidechainRouteSnapshots,
            ...captureModulationSnapshots(trackId, modulators),
            listOrder: {
                trackIds: tracks.map((candidate) => candidate.id),
                automationLaneIds: autoState?.lanes.map((lane) => lane.id) ?? [],
                takeLaneIds,
                sidechainRouteIds: sidechainRoutes.map((route) => route.id),
                modulatorIds: modulators.map((modulator) => modulator.id),
            },
        },
        track,
        remainingTracks
    );
}
