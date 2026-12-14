import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';

import { type Track } from '../../models/Track';
import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';

export function collectLiveStripTrackIds(tracks: readonly Track[]): Set<string> {
    const counts = new Map<string, number>();
    for (const track of tracks) {
        counts.set(track.id, (counts.get(track.id) ?? 0) + 1);
    }
    return new Set(
        tracks
            .filter((track) => counts.get(track.id) === 1 && shouldCreateLiveTrackStrip(track, hostsPadOutputs))
            .map((track) => track.id)
    );
}
