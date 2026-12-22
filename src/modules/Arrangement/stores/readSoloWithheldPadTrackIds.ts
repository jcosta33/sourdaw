import { deriveEffectiveAudibility } from './effectiveAudibility';
import { readLiveStripTrackIds } from './liveStripTrackIds';
import { soloModeStore } from './soloModeStore';
import { trackStore } from './trackStore';

/** The kit pads whose notes the engaged solo withholds from live playback. */
export function readSoloWithheldPadTrackIds(hostsPadOutputs: (deviceType: string) => boolean): ReadonlySet<string> {
    const tracks = trackStore.value?.tracks ?? [];
    // The scheduler asks every window; with no solo there is nothing to plan.
    if (!tracks.some((track) => track.soloed)) {
        return new Set();
    }
    return deriveEffectiveAudibility({
        tracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        stripTrackIds: readLiveStripTrackIds(tracks, hostsPadOutputs),
    }).withheldPadTrackIds;
}
