import { type Track } from './Track';

/**
 * Drops the track fields that view controls write with no undo entry: a folder's fold and
 * the visibility of variation lanes. They are saved with the project but are no edit, so
 * a guard that asks whether a track was edited leaves them out. Track height and hiding
 * are undoable actions and stay in.
 */
export function withoutTrackViewFields<TTrack extends { collapsed?: unknown; showVariationLanes?: unknown }>(
    track: TTrack
): Omit<TTrack, 'collapsed' | 'showVariationLanes'> {
    const { collapsed: _collapsed, showVariationLanes: _showVariationLanes, ...edited } = track;
    return edited;
}

/** The tracks a restore writes: the snapshot's, shown the way the live tracks are shown now. */
export function keepLiveTrackViewFields(restored: readonly Track[], live: readonly Track[]): Track[] {
    const liveTracks = new Map(live.map((track) => [track.id, track]));
    return restored.map((track) => {
        const liveTrack = liveTracks.get(track.id);
        if (liveTrack === undefined) {
            return track;
        }
        const shown: Track = { ...withoutTrackViewFields(track), collapsed: liveTrack.collapsed };
        // An absent field stays absent: the restore compares own keys to tell whether tracks changed.
        if (Object.hasOwn(liveTrack, 'showVariationLanes')) {
            shown.showVariationLanes = liveTrack.showVariationLanes;
        }
        return shown;
    });
}
