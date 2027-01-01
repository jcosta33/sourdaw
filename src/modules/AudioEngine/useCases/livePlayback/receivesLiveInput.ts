import { type Track } from '#/modules/Arrangement/stores';

/** Include armed auto input so a live player's signal cannot lose its carrier. */
export function receivesLiveInput(track: Track): boolean {
    return track.inputMonitoring === 'on' || (track.inputMonitoring === 'auto' && track.armed);
}
