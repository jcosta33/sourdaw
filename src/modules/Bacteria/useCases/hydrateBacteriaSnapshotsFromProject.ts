import { type BacteriaSnapshot } from '../models/BacteriaPatch';
import { fromBacteriaSnapshotsState } from '../models/BacteriaSnapshotsState';

import { findProjectDeviceState } from './findProjectDeviceState';

/**
 * Read back the XY-morph snapshots project truth holds for a device, or null
 * when it holds none.
 *
 * A pure read on purpose, mirroring `hydrateBacteriaModAssignmentsFromProject`:
 * it never writes `bacteriaStore`, so calling it does not itself count as an
 * edit for the persistence subscriber watching that store.
 */
export function hydrateBacteriaSnapshotsFromProject(deviceId: string): BacteriaSnapshot[] | null {
    const deviceState = findProjectDeviceState(deviceId);
    if (!deviceState) {
        return null;
    }
    return fromBacteriaSnapshotsState(deviceState);
}
