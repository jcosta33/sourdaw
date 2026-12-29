import { type CrdtEntityIdentityByField } from '#/infra/store/storage/reconcileCrdtSlot';

import { encodeStoredDeviceParameterValues } from '../models/StoredDeviceParameterMigration';
import { type Device, type Track } from '../models/Track';

function encode_device_for_crdt(device: Device): Device {
    const parameterValues = encodeStoredDeviceParameterValues(device.type, device.parameterValues);
    return parameterValues === device.parameterValues ? device : { ...device, parameterValues };
}

function encode_track_for_crdt(track: Track): Track {
    const devices = track.devices.map(encode_device_for_crdt);
    return devices.every((device, index) => device === track.devices[index]) ? track : { ...track, devices };
}

/**
 * The document holds the stored encoding of each device's parameter values,
 * the inverse of the fill `normalize_device` applies on the way in, so a
 * filled legacy value never lands in the document on an unrelated write. See
 * `StoredDeviceParameterMigration`.
 */
export function encodeTracksForCrdt(tracks: Track[]): Track[] {
    const encoded = tracks.map(encode_track_for_crdt);
    return encoded.every((track, index) => track === tracks[index]) ? tracks : encoded;
}

export const trackCrdtEntityIdentity: CrdtEntityIdentityByField = {
    sends: (row) => (typeof row.busId === 'string' && row.busId.length > 0 ? row.busId : null),
};
