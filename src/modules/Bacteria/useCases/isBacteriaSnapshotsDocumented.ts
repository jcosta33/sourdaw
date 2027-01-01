import { DEFAULT_PATCH, type BacteriaSnapshot } from '../models/BacteriaPatch';
import { snapshotsEqual } from '../models/BacteriaSnapshotsState';

import { hydrateBacteriaSnapshotsFromProject } from './hydrateBacteriaSnapshotsFromProject';

/**
 * Whether the document already holds these morph snapshots for the device,
 * corner for corner (an absent chunk reads as the default empty corners).
 * Writing them would only dirty the project they were read from.
 */
export function isBacteriaSnapshotsDocumented(deviceId: string, snapshots: readonly BacteriaSnapshot[]): boolean {
    return snapshotsEqual(snapshots, hydrateBacteriaSnapshotsFromProject(deviceId) ?? DEFAULT_PATCH.snapshots);
}
