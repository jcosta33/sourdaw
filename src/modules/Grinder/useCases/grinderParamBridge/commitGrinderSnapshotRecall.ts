import { computeGrinderSnapshotPatch, getGrinderState, recallGrinderSnapshot } from '../../stores/grinderStore';

import { commitGrinderPatchBatch } from './commitGrinderPatchBatch';

/**
 * Commit a snapshot recall against the active patch base as one atomic undo step.
 */
export function commitGrinderSnapshotRecall(deviceId: string, snapshotIndex: number): Promise<void> {
    return commitGrinderPatchBatch(deviceId, () => {
        const state = getGrinderState(deviceId);
        const snapshot = state.basePatch.snapshots[snapshotIndex];
        const nextPatch = computeGrinderSnapshotPatch(state.basePatch, snapshotIndex);
        if (!snapshot || !nextPatch) {
            return null;
        }
        return {
            patch: nextPatch,
            groupLabel: `Recall Grinder snapshot ${snapshot.name}`,
            onCommitted: () => {
                recallGrinderSnapshot(deviceId, snapshotIndex);
            },
        };
    });
}
