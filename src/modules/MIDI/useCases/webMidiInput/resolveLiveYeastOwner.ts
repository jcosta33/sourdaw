import { findMidiTransformDevice } from '#/modules/AudioEngine/useCases';

import type { Device, Track } from '#/modules/Arrangement/stores';

export function resolveLiveYeastOwner(
    targetTrack: Track | undefined,
    instrumentTrack: Track | undefined
): { track: Track; device: Device } | null {
    if (targetTrack) {
        const targetYeast = findMidiTransformDevice(targetTrack.devices);
        if (targetYeast) {
            return { track: targetTrack, device: targetYeast };
        }
    }
    if (instrumentTrack) {
        const destYeast = findMidiTransformDevice(instrumentTrack.devices);
        if (destYeast) {
            return { track: instrumentTrack, device: destYeast };
        }
    }
    return null;
}
