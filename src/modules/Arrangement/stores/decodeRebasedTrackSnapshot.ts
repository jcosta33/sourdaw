import { migrateStoredDeviceParameterValues } from '../models/StoredDeviceParameterMigration';
import { type Device, type Track } from '../models/Track';

function decodeDevice(device: Device): Device {
    const parameterValues = migrateStoredDeviceParameterValues(device.type, device.parameterValues);
    return parameterValues === device.parameterValues ? device : { ...device, parameterValues };
}

/**
 * Decodes the stored device-parameter encoding a rebased track snapshot
 * carries. Only the device parameter values are encoded in the document; a
 * full snapshot sanitize would also drop a legacy dormant `vca` row that the
 * pending write already carries, hiding a track the write came to clean up.
 */
export function decodeRebasedTrackSnapshot(value: { tracks: Track[] }): Track[] {
    return value.tracks.map((track) => {
        const devices = track.devices.map(decodeDevice);
        return devices.every((device, index) => device === track.devices[index]) ? track : { ...track, devices };
    });
}
