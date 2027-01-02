import {
    type ClipAudibleWindow,
    resolveClipAudibleWindow,
    resolveClipBeatOrigin,
    resolveClipSongGridOrigin,
} from '#/utils/clipLoopOrigin';

/** The arrangement placement fields that decide which stored notes play. */
export type ClipPlacement = {
    startBeat: number;
    endBeat: number;
    midiOffsetBeats: number;
    loopEnabled: boolean;
    configuredLoopLengthBeats?: number;
    loopOriginBeat?: number;
};

type AudibleNoteWindow = ClipAudibleWindow;

/**
 * The span of stored-note time one pass of a clip renders: from the clip's
 * MIDI offset, carried back by a loop anchor's trim advance, for the clip's
 * length or its loop length while looping. Playback cuts every note to the
 * pass, so a note crossing the end sounds only up to it and a note starting at
 * or past the end is silent. Below the start the anchor decides
 * (`isBeatInClipLoopWindow`): without one, a note starting earlier still sounds
 * from the start on; with one, a note starting below it is dropped whole.
 *
 * Returns `undefined` for a clip without a finite positive length (an unplaced
 * clip), which has no window to draw or convert against.
 */
export function resolveAudibleNoteWindow(placement: ClipPlacement): AudibleNoteWindow | undefined {
    return resolveClipAudibleWindow({
        ...placement,
        loopLength: placement.configuredLoopLengthBeats,
    });
}

/** Converts a stored clip-relative beat into piano-roll / lane content pixels. */
export function beatToPianoRollX(beat: number, beatWidth: number, originBeat = 0): number {
    return (beat - originBeat) * beatWidth;
}

/** Converts piano-roll / lane content pixels into a stored clip-relative beat. */
export function pianoRollXToBeat(x: number, beatWidth: number, originBeat = 0): number {
    return x / beatWidth + originBeat;
}

type OriginTrackClip = {
    id: string;
    startBeat?: number;
    endBeat?: number;
    midiOffsetBeats?: number;
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
};

function findTrackClipById(
    clipId: string | null,
    tracks: readonly { clips: readonly OriginTrackClip[] }[]
): OriginTrackClip | undefined {
    if (!clipId) {
        return undefined;
    }
    for (const track of tracks) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip;
        }
    }
    return undefined;
}

/** Resolves `originBeat` for `clipId` from a track list, falling back to `0`. */
export function resolveClipBeatOriginForTracks(
    clipId: string | null,
    tracks: readonly { clips: readonly OriginTrackClip[] }[]
): number {
    const clip = findTrackClipById(clipId, tracks);
    if (!clip || clip.startBeat === undefined || clip.endBeat === undefined) {
        return 0;
    }
    return resolveClipBeatOrigin({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        midiOffsetBeats: clip.midiOffsetBeats,
        loopEnabled: clip.loopEnabled,
        loopLength: clip.loopLength,
        loopOriginBeat: clip.loopOriginBeat,
    });
}

/** Resolves the song-beat grid origin for `clipId` from a track list, falling back to `0`. */
export function resolveClipSongGridOriginForTracks(
    clipId: string | null,
    tracks: readonly { clips: readonly OriginTrackClip[] }[]
): number {
    const clip = findTrackClipById(clipId, tracks);
    if (!clip || clip.startBeat === undefined) {
        return 0;
    }
    return resolveClipSongGridOrigin({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        midiOffsetBeats: clip.midiOffsetBeats,
        loopEnabled: clip.loopEnabled,
        loopLength: clip.loopLength,
        loopOriginBeat: clip.loopOriginBeat,
    });
}
