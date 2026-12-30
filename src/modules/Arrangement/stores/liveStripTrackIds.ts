import { type Track } from '../models/Track';

import { shouldCreateLiveTrackStrip } from './trackEligibility';

/**
 * The ids solo acts on live: tracks that own a strip. An id that appears more
 * than once has no unambiguous solo owner, so it neither engages nor answers.
 */
export function readLiveStripTrackIds(
    tracks: readonly Track[],
    hostsPadOutputs: (deviceType: string) => boolean
): ReadonlySet<string> {
    return new Set(
        tracks
            .filter(
                (track) =>
                    shouldCreateLiveTrackStrip(track, hostsPadOutputs) &&
                    tracks.filter((candidate) => candidate.id === track.id).length === 1
            )
            .map((track) => track.id)
    );
}
