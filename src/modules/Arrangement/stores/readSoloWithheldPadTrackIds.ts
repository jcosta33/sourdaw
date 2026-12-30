import { deriveEffectiveAudibility, hasActiveSolo } from './effectiveAudibility';
import { readLiveStripTrackIds } from './liveStripTrackIds';
import { soloModeStore } from './soloModeStore';
import { trackStore } from './trackStore';

/** The kit pads and pad-host folders the engaged solo withholds from playback. */
export function readSoloPadWithholding(hostsPadOutputs: (deviceType: string) => boolean): {
    withheldPadTrackIds: ReadonlySet<string>;
    withheldPadHostTrackIds: ReadonlySet<string>;
} {
    const tracks = trackStore.value?.tracks ?? [];
    const stripTrackIds = readLiveStripTrackIds(tracks, hostsPadOutputs);
    // The scheduler asks every window; with no solo there is nothing to plan.
    if (!hasActiveSolo({ tracks, stripTrackIds })) {
        return { withheldPadTrackIds: new Set(), withheldPadHostTrackIds: new Set() };
    }
    const padHostTrackIds = new Set(
        tracks
            .filter((track) => track.kind === 'folder' && track.devices.some((device) => hostsPadOutputs(device.type)))
            .map((track) => track.id)
    );
    const { withheldPadTrackIds, withheldPadHostTrackIds } = deriveEffectiveAudibility({
        tracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        stripTrackIds,
        padHostTrackIds,
    });
    return { withheldPadTrackIds, withheldPadHostTrackIds };
}

/** The kit pads whose notes the engaged solo withholds from live playback. */
export function readSoloWithheldPadTrackIds(hostsPadOutputs: (deviceType: string) => boolean): ReadonlySet<string> {
    return readSoloPadWithholding(hostsPadOutputs).withheldPadTrackIds;
}
