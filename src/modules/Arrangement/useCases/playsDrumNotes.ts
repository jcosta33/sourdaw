import { isDrumDevice, isToasterDevice, resolveToasterPadBinding } from '#/modules/AudioEngine/useCases';

import type { Track } from '../models/Track';

type DrumNoteTrack = Pick<Track, 'id' | 'parentId' | 'devices'>;

/** Whether a track's notes sound a drum instrument. */
export function playsDrumNotes(tracks: readonly DrumNoteTrack[], track: DrumNoteTrack): boolean {
    // A pad child's notes play on its parent's Toaster, whatever it holds itself.
    const playsAPad = track.parentId !== null && resolveToasterPadBinding(tracks, track.id) !== undefined;
    return playsAPad || track.devices.some((device) => isDrumDevice(device.type) || isToasterDevice(device.type));
}
