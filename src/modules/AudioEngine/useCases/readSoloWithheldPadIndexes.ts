import { readSoloPadWithholding, trackStore } from '#/modules/Arrangement/stores';

import { hostsPadOutputs } from './deviceCapabilities/hostsPadOutputs';
import { resolveToasterPadBinding } from './resolveToasterPadBinding';

const TOASTER_PAD_COUNT = 16;

/**
 * The pads of this device's kit whose hits the engaged solo withholds. A
 * withheld kit folder loses every pad except those bound to a pad track that
 * is not itself withheld, so an untracked pad cannot play.
 */
export function readSoloWithheldPadIndexes(deviceId: string): ReadonlySet<number> {
    const padIndexes = new Set<number>();
    const { withheldPadTrackIds, withheldPadHostTrackIds } = readSoloPadWithholding(hostsPadOutputs);
    // The sequencer asks on every step; with nothing withheld there is no kit to find.
    if (withheldPadTrackIds.size === 0 && withheldPadHostTrackIds.size === 0) {
        return padIndexes;
    }
    const tracks = trackStore.value?.tracks ?? [];
    const kitTrack = tracks.find((track) => track.devices.some((device) => device.id === deviceId));
    if (!kitTrack) {
        return padIndexes;
    }
    if (withheldPadHostTrackIds.has(kitTrack.id)) {
        const children = tracks.filter((track) => track.parentId === kitTrack.id);
        for (let pad = 0; pad < TOASTER_PAD_COUNT; pad++) {
            const child = children[pad];
            if (!child || withheldPadTrackIds.has(child.id)) {
                padIndexes.add(pad);
            }
        }
        return padIndexes;
    }
    for (const trackId of withheldPadTrackIds) {
        const binding = resolveToasterPadBinding(tracks, trackId);
        if (binding && binding.toasterParentTrackId === kitTrack.id) {
            padIndexes.add(binding.padIndex);
        }
    }
    return padIndexes;
}
