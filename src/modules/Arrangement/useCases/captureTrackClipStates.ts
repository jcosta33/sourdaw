import { type MidiCcSnapshot, type MidiNotesSnapshot, type MidiPitchBendSnapshot } from '#/modules/MIDI/events';
import { midiStore } from '#/modules/MIDI/stores';

import { type TrackClipStateSnapshot, type TrackCollectionFieldsSnapshot } from '../events/arrangementTrackSnapshots';
import { type Track } from '../models/Track';
import { getHeldClips } from '../models/TrackAlternativeClips';
import { readClipSatelliteEntry } from '../stores/clipSatelliteState';

import { readClipScopedAutomationLanes } from './clip/readClipScopedAutomationLanes';
import { readTrackMixerAutomationLanes } from './clip/readTrackMixerAutomationLanes';
import { captureRetiredTakeLanes } from './comping/captureRetiredTakeLanes';
import { getTrackStoreState } from './getTrackStoreState';

/**
 * Snapshot named tracks' clip collections and everything a collection rewrite
 * destroys alongside them — the general primitive `cutClip`, `pasteClip`,
 * `flattenTrack` and `consolidateAllTracks` build their guarded restore on. A pure
 * read, taken via two separate calls: `expected` is what the store is expected to
 * hold at the moment the restore runs, and `replacement` is what it should hold
 * afterwards. For an inverse action that is the post-write state and the pre-write
 * state respectively; for a redo it is the other way round.
 *
 * "Everything" is load-bearing, and each part is here because a forward path
 * removes it:
 *
 * - **Track fields.** `flattenTrack` rewrites `kind`, `devices`, the freeze state
 *   and the alternative lanes; a `destination: 'replace'` bounce empties `devices`.
 * - **MIDI satellites**, addressed by clip id across every lane including hidden
 *   alternatives — a restore that dropped a hidden alternative's notes would
 *   corrupt it the next time that alternative became active.
 * - **Clip satellites and clip-scoped automation lanes.** `removeClip` calls
 *   `removeClipSatelliteData`, which deletes a clip's gain envelope, its warp
 *   state, and every automation lane keyed to it. Cut reaches that path directly,
 *   and so does whatever a paste displaces.
 *
 * `stripSilence` is deliberately not one of the callers: it owns a purpose-built
 * inverse in `restoreStripSilenceState`, which *migrates* clip-scoped automation
 * lanes onto the segments it produced. This snapshot restores lanes to the clips
 * they were captured against and cannot express that re-keying.
 *
 * A track id absent from the live store is skipped rather than throwing —
 * `describe()` runs before `execute()`, so a track already gone by the time
 * undo replays is exactly the divergence `handleRestoreTrackClipStates`
 * refuses on, not a capture-time error.
 *
 * `retiringClipIds` names the pre-existing clips whose removal retires takes
 * through `removeClip`, so the capture can carry the lanes that removal will
 * retire and undo can put them back; a capture that names any carries the
 * `retiredTakeLanes` key even when it found none, which is how the restore tells
 * a take-retiring route from one that never captured. `cutClip` passes it for
 * the clips it removes directly; `flattenTrack` and `consolidateAllTracks` pass
 * the clip ids their forwards replace and retire those takes through
 * `removeTakesForClips`, since their collection rewrite never reaches
 * `removeClip`. `pasteClip` removes only ids it minted moments earlier.
 *
 * Two more routes drop pre-existing clips outside `removeClip`, and both retire
 * the takes through their own transactions rather than through this capture:
 * Delete Time and Delete Time Range retire the fully-removed clips' takes in
 * their publish sweep and carry the retired lanes in the operation's own
 * restore plan (#4520), and undoing the `splitClip` action retires and
 * reinstates the right half's takes through the `restoreClipSplitState`
 * payload (#4521). This capture deliberately does not extend to either.
 */
export type CaptureTrackClipStatesOptions = {
    readonly includeMixerState?: boolean;
};

type MutableTrackCollectionFields = {
    -readonly [Key in keyof TrackCollectionFieldsSnapshot]: TrackCollectionFieldsSnapshot[Key];
};

type MutableTrackClipStateSnapshot = {
    -readonly [Key in keyof TrackClipStateSnapshot]: TrackClipStateSnapshot[Key];
};

function captureTrackFields(track: Track, includeMixerState: boolean): TrackCollectionFieldsSnapshot {
    const fields: MutableTrackCollectionFields = {
        kind: track.kind,
        devices: track.devices,
        frozen: track.frozen,
        freezeState: track.freezeState,
        activeAlternativeId: track.activeAlternativeId,
        alternatives: track.alternatives,
    };
    if (includeMixerState) {
        fields.gain = track.gain;
        fields.pan = track.pan;
    }
    if (track.frozenBufferId !== undefined) {
        fields.frozenBufferId = track.frozenBufferId;
    }
    return structuredClone(fields);
}

function captureMidiSatellites(
    midiState: typeof midiStore.value,
    clipIds: readonly string[]
): {
    midiNotesByClipId: Record<string, MidiNotesSnapshot>;
    midiCcByClipId: Record<string, MidiCcSnapshot>;
    midiPitchBendByClipId: Record<string, MidiPitchBendSnapshot>;
} {
    const midiNotesByClipId: Record<string, MidiNotesSnapshot> = {};
    const midiCcByClipId: Record<string, MidiCcSnapshot> = {};
    const midiPitchBendByClipId: Record<string, MidiPitchBendSnapshot> = {};
    if (!midiState) {
        return { midiNotesByClipId, midiCcByClipId, midiPitchBendByClipId };
    }
    for (const clipId of clipIds) {
        if (midiState.notesByClipId[clipId]) {
            midiNotesByClipId[clipId] = structuredClone(midiState.notesByClipId[clipId]);
        }
        if (midiState.ccByClipId[clipId]) {
            midiCcByClipId[clipId] = structuredClone(midiState.ccByClipId[clipId]);
        }
        if (midiState.pitchBendByClipId[clipId]) {
            midiPitchBendByClipId[clipId] = structuredClone(midiState.pitchBendByClipId[clipId]);
        }
    }
    return { midiNotesByClipId, midiCcByClipId, midiPitchBendByClipId };
}

function captureSingleTrackClipState(
    track: Track,
    midiState: typeof midiStore.value,
    retiringClipIdSet: ReadonlySet<string>,
    includeMixerState: boolean
): TrackClipStateSnapshot {
    const clips = structuredClone(track.clips);
    // Only the clips the track holds now: the active alternative's stored copy
    // is stale between switches and can name a clip since moved to another
    // track, whose MIDI, satellites and lanes are not this track's to restore.
    const clipIds = [...new Set(getHeldClips(track).map((clip) => clip.id))];
    const { midiNotesByClipId, midiCcByClipId, midiPitchBendByClipId } = captureMidiSatellites(midiState, clipIds);
    const clipSatellites = clipIds
        .map((clipId) => readClipSatelliteEntry(clipId))
        .filter((entry) => entry.gainEnvelope !== null || entry.warpState !== null);
    const clipAutomationLanes = structuredClone(readClipScopedAutomationLanes(clipIds));
    // Intersect against every clip the track holds, not the active
    // collection alone: routes like flatten retire takes of hidden-alternative
    // clips too, and an id dropped here is a take the undo never restores.
    const trackRetiringClipIds = clipIds.filter((clipId) => retiringClipIdSet.has(clipId));

    const snapshot: MutableTrackClipStateSnapshot = {
        trackId: track.id,
        clips,
        trackFields: captureTrackFields(track, includeMixerState),
        midiNotesByClipId,
        midiCcByClipId,
        midiPitchBendByClipId,
        clipSatellites,
        clipAutomationLanes,
    };
    if (includeMixerState) {
        snapshot.mixerAutomationLanes = structuredClone(readTrackMixerAutomationLanes(track.id));
    }
    // A capture that names no retiring clip belongs to a route that retires no
    // take-lane state, so the key is omitted entirely rather than left empty:
    // the restore reads its presence to decide whether a redo may re-retire
    // takes for the clips it drops, and an empty capture must not be
    // indistinguishable from "this route never captured".
    if (trackRetiringClipIds.length > 0) {
        snapshot.retiredTakeLanes = captureRetiredTakeLanes(trackRetiringClipIds);
    }
    return snapshot;
}

export function captureTrackClipStates(
    trackIds: readonly string[],
    retiringClipIds: readonly string[] = [],
    options?: CaptureTrackClipStatesOptions
): TrackClipStateSnapshot[] {
    const trackState = getTrackStoreState();
    if (!trackState) {
        return [];
    }
    const midiState = midiStore.value;
    const retiringClipIdSet = new Set(retiringClipIds);
    const includeMixerState = options?.includeMixerState === true;

    const snapshots: TrackClipStateSnapshot[] = [];
    for (const trackId of trackIds) {
        const track = trackState.tracks.find((candidate) => candidate.id === trackId);
        if (!track) {
            continue;
        }
        snapshots.push(captureSingleTrackClipState(track, midiState, retiringClipIdSet, includeMixerState));
    }

    return snapshots;
}
