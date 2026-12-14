import { trackStore } from '#/modules/Arrangement/stores';

import { type BacteriaSnapshot } from '../models/BacteriaPatch';
import { fromBacteriaSnapshotsState } from '../models/BacteriaSnapshotsState';

/**
 * Read back the XY-morph snapshots project truth holds for a device, or null
 * when it holds none.
 *
 * A pure read on purpose, mirroring `hydrateBacteriaModAssignmentsFromProject`:
 * it never writes `bacteriaStore`, so calling it does not itself count as an
 * edit for the persistence subscriber watching that store.
 */
export function hydrateBacteriaSnapshotsFromProject(deviceId: string): BacteriaSnapshot[] | null {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return null;
    }

    for (const track of tracks) {
        for (const device of track.devices) {
            if (device.id !== deviceId) {
                continue;
            }
            if (!device.deviceState) {
                return null;
            }
            return fromBacteriaSnapshotsState(device.deviceState);
        }
    }
    return null;
}
