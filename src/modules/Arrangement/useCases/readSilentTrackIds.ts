import { type Track } from '../models/Track';
import { soloModeStore, type SoloModeState } from '../stores/soloModeStore';
import { type TrackStoreState } from '../stores/trackStore';

import { readLiveAudibility } from './readLiveAudibility';

const NO_TRACKS: Track[] = [];

// The solo derivation is quadratic in tracks, and a scroll step rebuilds the
// model over the same track array, so its last result is kept.
const silentCache: {
    tracks: Track[] | null;
    soloMode: SoloModeState['soloMode'] | null;
    silentTrackIds: ReadonlySet<string>;
} = {
    tracks: null,
    soloMode: null,
    silentTrackIds: new Set(),
};

/**
 * The tracks drawn as silent: muted themselves, or silenced by another track's
 * solo. The same set comes back until the track array or the solo mode changes.
 */
export function readSilentTrackIds(
    trackState: TrackStoreState | null,
    soloMode: SoloModeState['soloMode'] = soloModeStore.value?.soloMode ?? 'sip'
): ReadonlySet<string> {
    const tracks = trackState?.tracks ?? NO_TRACKS;
    if (tracks === silentCache.tracks && soloMode === silentCache.soloMode) {
        return silentCache.silentTrackIds;
    }

    const silentTrackIds = new Set(tracks.filter((track) => track.muted).map((track) => track.id));
    if (tracks.some((track) => track.soloed)) {
        for (const [trackId, soloGated] of readLiveAudibility(tracks, soloMode).soloGatedByTrackId) {
            if (soloGated) {
                silentTrackIds.add(trackId);
            }
        }
    }

    silentCache.tracks = tracks;
    silentCache.soloMode = soloMode;
    silentCache.silentTrackIds = silentTrackIds;
    return silentTrackIds;
}
