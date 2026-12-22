import { readSoloWithheldPadTrackIds, trackStore } from '#/modules/Arrangement/stores';

import { hostsPadOutputs } from './deviceCapabilities/hostsPadOutputs';
import { resolveToasterPadBinding } from './resolveToasterPadBinding';

/** The pads of this device's kit whose hits the engaged solo withholds. */
export function readSoloWithheldPadIndexes(deviceId: string): ReadonlySet<number> {
    const padIndexes = new Set<number>();
    const withheldTrackIds = readSoloWithheldPadTrackIds(hostsPadOutputs);
    // The sequencer asks on every step; with nothing withheld there is no kit to find.
    if (withheldTrackIds.size === 0) {
        return padIndexes;
    }
    const tracks = trackStore.value?.tracks ?? [];
    const kitTrack = tracks.find((track) => track.devices.some((device) => device.id === deviceId));
    for (const trackId of withheldTrackIds) {
        const binding = resolveToasterPadBinding(tracks, trackId);
        if (binding && binding.toasterParentTrackId === kitTrack?.id) {
            padIndexes.add(binding.padIndex);
        }
    }
    return padIndexes;
}
