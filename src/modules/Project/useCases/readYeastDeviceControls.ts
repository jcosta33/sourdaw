import { trackStore } from '#/modules/Arrangement/stores';

import { yeastScalarReadPort } from '../ports/yeastScalarReadPort';

/** Reads the rack and current unique track owner of an exact live Yeast device. */
export function readYeastDeviceControls(deviceId: string) {
    const owners = (trackStore.value?.tracks ?? []).flatMap((track) =>
        track.devices.filter((device) => device.id === deviceId).map((device) => ({ track, device }))
    );
    const owner = owners[0];
    if (owners.length !== 1 || !owner || owner.device.type !== 'yeast') {
        return null;
    }
    const rack = yeastScalarReadPort.read(deviceId);
    if (!rack || rack.deviceId !== deviceId) {
        return null;
    }
    return { ...rack, trackId: owner.track.id, trackFrozen: owner.track.frozen === true };
}
