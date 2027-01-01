import { type TrackRoutingPatchSnapshot } from '../../events/arrangementTrackSnapshots';
import { type Track } from '../../models/Track';

/**
 * The MIDI routes flattening a track to audio invalidates: its own outgoing route
 * and every route pointing at it. Each patch expects the cleared state and restores
 * the captured route, so the same snapshot serves undo and its reverse serves redo.
 */
export function captureFlattenMidiRouteClearing(
    tracks: readonly Track[],
    flattenedTrackId: string
): TrackRoutingPatchSnapshot[] {
    const invalidated = tracks.filter(
        (track) =>
            track.midiOutputTrackId !== null &&
            (track.id === flattenedTrackId || track.midiOutputTrackId === flattenedTrackId)
    );
    return structuredClone(
        invalidated.map((track) => ({
            trackId: track.id,
            expected: {
                outputId: track.outputId,
                sends: track.sends,
                midiOutputTrackId: null,
            },
            replacement: {
                outputId: track.outputId,
                sends: track.sends,
                midiOutputTrackId: track.midiOutputTrackId,
            },
        }))
    );
}
