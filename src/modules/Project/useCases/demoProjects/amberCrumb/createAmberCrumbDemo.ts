import { addAmberCrumbMidi } from './addAmberCrumbMidi';
import { createAmberCrumbTracks } from './createAmberCrumbTracks';
import { finalizeAmberCrumb } from './finalizeAmberCrumb';
import { restoreAmberCrumbAutomation } from './restoreAmberCrumbAutomation';
import { setupAmberCrumbMaster } from './setupAmberCrumbMaster';

/**
 * Amber Crumb — 84 BPM D Dorian, 64 bars of swung boom-bap lo-fi.
 * Sixteen editable MIDI tracks center on a folder-hosted Toaster kit, an amped
 * Rhodes, felt Grand Boule, and granular textures.
 */
export async function createAmberCrumbDemo(): Promise<void> {
    const tracks = createAmberCrumbTracks();
    addAmberCrumbMidi(tracks);
    const masterWidthDeviceId = setupAmberCrumbMaster(tracks.masterTrack);
    restoreAmberCrumbAutomation(tracks, masterWidthDeviceId);
    await finalizeAmberCrumb(tracks);
}
