import { type MidiLearnDependencies } from './midiLearnDependencies';

import type { Track } from '#/modules/Arrangement/stores';

/**
 * Resolve the track and device ID for a `fermenterGlobalParam` mapping.
 *
 * When `deviceId` is specified, only that exact Fermenter instance matches —
 * if missing or deleted, returns `undefined` rather than falling back to
 * another Fermenter. When `deviceId` is `undefined` (unmigrated legacy
 * mapping), returns the first Fermenter found across tracks.
 */
export function resolveFermenterTarget(
    deps: MidiLearnDependencies,
    deviceId?: string
): { track: Track; deviceId: string } | undefined {
    const tracks = deps.getAllTracks();

    if (deviceId !== undefined) {
        for (const track of tracks) {
            const matchedDevice = track.devices.find((device) => device.id === deviceId);
            if (matchedDevice && deps.findFermenterDevice([matchedDevice])) {
                return { track, deviceId: matchedDevice.id };
            }
        }
        return undefined;
    }

    for (const track of tracks) {
        const fermenter = deps.findFermenterDevice(track.devices);
        if (fermenter) {
            return { track, deviceId: fermenter.id };
        }
    }

    return undefined;
}
