import { type AppAction } from '#/utils/handlerContract';
import { isCommittedLoopStation } from '#/utils/loopStationProjectData';

import { type TakeLane } from '../models/TakeLane';
import { getHeldClips } from '../models/TrackAlternativeClips';
import { decodeExactTakeLaneSnapshots } from '../stores/takeLaneStore';
import { decodeTrackSnapshot } from '../stores/trackSnapshotDecode';
import { type Track } from '../stores/trackStore';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

export type DecodedRestoredTrackRows = {
    track: Track;
    takeLanes: TakeLane[];
    ownClipIds: ReadonlySet<string>;
};

// The capture copies kind and parent from the row it snapshots; a decoded row
// holds `parentId: null` where the payload may carry it absent.
function describesRow(payload: RestoreTrackPayload, track: Track): boolean {
    return payload.trackKind === track.kind && (payload.trackParentId ?? null) === track.parentId;
}

// The capture keys MIDI data and satellites by the clips the row holds: its
// own clips and each inactive alternative's. The active alternative's stored
// copy is stale and may name a clip since moved to another track, so a key
// naming it, or any other clip, would overwrite another track's clip data.
function keysOnlyOwnClips(payload: RestoreTrackPayload, ownClipIds: ReadonlySet<string>): boolean {
    return [
        ...Object.keys(payload.midiNotesByClipId),
        ...Object.keys(payload.midiCcByClipId),
        ...Object.keys(payload.midiPitchBendByClipId),
        ...payload.clipSatellites.map((entry) => entry.clipId),
    ].every((clipId) => ownClipIds.has(clipId));
}

// The capture takes the modulators the track owns, whose own mappings may
// target any track, and only the mappings other tracks' modulators aim at the
// track. Restoring appends each mapping to the live modulator it names and
// adds each owned modulator under the payload's track, so a mapping aimed
// elsewhere or a modulator owned elsewhere would write into another track's
// modulation.
function modulationBelongsToTrack(payload: RestoreTrackPayload): boolean {
    return (
        payload.ownedModulatorSnapshots.every((modulator) => modulator.trackId === payload.trackId) &&
        payload.incomingModulationMappingSnapshots.every((entry) => entry.mapping.targetTrackId === payload.trackId)
    );
}

// Every clip a track holds, live or in a stored alternative copy, names that
// track: moves, paste and duplication rewrite `trackId`, and switching or
// deleting an alternative refuses a clip that names another track.
function holdsOnlyOwnClips(track: Track): boolean {
    return [track.clips, ...track.alternatives.map((alternative) => alternative.clips)].every((clips) =>
        clips.every((clip) => clip.trackId === track.id)
    );
}

function committedLoopsBelongToTrack(slots: RestoreTrackPayload['committedLoopSlots'], track: Track): boolean {
    return (
        slots === undefined ||
        (isCommittedLoopStation({ slots }) &&
            slots.every((loop) => loop.trackId === track.id && track.kind === 'audio'))
    );
}

/**
 * The payload's contract types name only identities; the capture writes whole
 * store rows. Decoding them through the stores' own row laws restores exactly
 * what the store held, and refuses a payload that is not a row of this track.
 */
export function decodeRestoredTrackRows(payload: RestoreTrackPayload): DecodedRestoredTrackRows | null {
    const track = decodeTrackSnapshot(payload.trackSnapshot);
    const takeLanes = decodeExactTakeLaneSnapshots(payload.takeLaneSnapshots);
    if (track?.id !== payload.trackId || !committedLoopsBelongToTrack(payload.committedLoopSlots, track)) {
        return null;
    }
    const ownClipIds = new Set(getHeldClips(track).map((clip) => clip.id));
    if (
        !holdsOnlyOwnClips(track) ||
        !describesRow(payload, track) ||
        !keysOnlyOwnClips(payload, ownClipIds) ||
        payload.automationLaneSnapshots.some((lane) => lane.trackId !== payload.trackId) ||
        !modulationBelongsToTrack(payload) ||
        !takeLanes ||
        takeLanes.some((lane) => lane.trackId !== payload.trackId)
    ) {
        return null;
    }
    return { track, takeLanes, ownClipIds };
}
