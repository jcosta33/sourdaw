import { getTrackStoreState, setDeviceState, setTrackState } from '#/modules/Arrangement/useCases';

import { templateDeviceContent } from '../../projectTemplates/templateHelpers/templateDeviceContent';

import type { Track } from '#/modules/Arrangement/stores';

/** Commit the demo's tracks and seed the authored default Toaster kit when the device has none. */
export function seedNebulaToasterState(tracks: Track[], toasterFolder: Track, selectedTrackId: string): Track[] {
    setTrackState({ tracks, selectedTrackId });
    const device = toasterFolder.devices[0];
    if (device === undefined) {
        throw new Error(`The "${toasterFolder.name}" folder has no device to carry its Toaster state.`);
    }
    if (device.deviceState === undefined) {
        const content = templateDeviceContent.read('createNebulaDriftDemo');
        if (!setDeviceState({ deviceId: device.id, state: content.toasterDeviceState() })) {
            throw new Error(`The "${toasterFolder.name}" Toaster is missing from the committed track state.`);
        }
    }
    const committedTracks = getTrackStoreState()?.tracks;
    if (committedTracks === undefined) {
        throw new Error('The Nebula Drift tracks were not committed.');
    }
    return committedTracks;
}
