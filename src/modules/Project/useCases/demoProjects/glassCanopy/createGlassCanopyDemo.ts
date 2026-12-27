import { addGlassCanopyMidi } from './addGlassCanopyMidi';
import { createGlassCanopyTracks } from './createGlassCanopyTracks';
import { finalizeGlassCanopy } from './finalizeGlassCanopy';
import { restoreGlassCanopyAutomation } from './restoreGlassCanopyAutomation';
import { setupGlassCanopyMaster } from './setupGlassCanopyMaster';

/**
 * Glass Canopy — 74 BPM D major, 84 bars of lyrical, cinematic orchestral music.
 * Thirty editable MIDI parts center on ten Levain string layers, supported by
 * winds, brass, Grand Boule, orchestral colors, percussion and shared spaces.
 */
export async function createGlassCanopyDemo(): Promise<void> {
    const tracks = createGlassCanopyTracks();
    addGlassCanopyMidi(tracks);
    const masterWidthDeviceId = setupGlassCanopyMaster(tracks.masterTrack);
    restoreGlassCanopyAutomation(tracks, masterWidthDeviceId);
    await finalizeGlassCanopy(tracks);
}
