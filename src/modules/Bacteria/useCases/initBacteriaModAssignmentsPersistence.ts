import { createUserAppActionRefusalEpisodes } from '#/modules/Command/useCases';

import { type BacteriaModAssignment, type BacteriaSnapshot } from '../models/BacteriaPatch';
import { bacteriaStore } from '../stores/bacteriaStore';

import { commitBacteriaDeviceState } from './commitBacteriaModAssignments';
import { isBacteriaModAssignmentsDocumented } from './isBacteriaModAssignmentsDocumented';
import { isBacteriaSnapshotsDocumented } from './isBacteriaSnapshotsDocumented';

/**
 * Mirror every Bacteria modulation-routing and morph-snapshot edit into project truth.
 *
 * The panel's routing and snapshot-capture gestures update the session store before this
 * subscriber writes their chunk. Factory presets write the table inside their project
 * action (while preserving existing `deviceState.data` keys) and then hydrate the session
 * store from the published chunk.
 *
 * Change is detected by **`modAssignments` and `snapshots` object identity**, not the
 * whole patch or state: `updateBacteriaMeters` rewrites `inputDb`/`outputDb`/`bandLevels`/`latency`
 * on every meter tick while keeping the same `patch`, `modAssignments`, and `snapshots`
 * references, so a coarser comparison would commit — and dirty the project — on every
 * meter frame.
 *
 * A device is recorded on first sight without committing: registration is a device's
 * first appearance, and the state it appears with is either the defaults, the state
 * just read back from the document by the load subscriber, or the state the panel's own
 * `hydrateBacteriaPatchFromProject` projected from `deviceState` on mount — none of the
 * three is an edit.
 *
 * Beyond that, a real identity change still skips the commit when the new value equals
 * what the document's current `deviceState` already decodes to. Re-hydrating values the
 * document already holds must not turn around and write, and dirty, the project it read from.
 */
export function initBacteriaModAssignmentsPersistence(): () => void {
    const committedTables = new Map<string, BacteriaModAssignment[]>();
    const committedSnapshots = new Map<string, BacteriaSnapshot[]>();
    const editedModDevices = new Set<string>();
    const editedSnapshotDevices = new Set<string>();

    const episodes = createUserAppActionRefusalEpisodes({
        onAdmitted: (deviceId) => {
            const state = bacteriaStore.value?.[deviceId];
            if (!state) {
                return;
            }
            const writeModAssignments =
                editedModDevices.has(deviceId) &&
                !isBacteriaModAssignmentsDocumented(deviceId, state.patch.modAssignments);
            const writeSnapshots =
                editedSnapshotDevices.has(deviceId) && !isBacteriaSnapshotsDocumented(deviceId, state.patch.snapshots);
            if (!writeModAssignments) {
                editedModDevices.delete(deviceId);
            }
            if (!writeSnapshots) {
                editedSnapshotDevices.delete(deviceId);
            }
            if (writeModAssignments || writeSnapshots) {
                commitBacteriaDeviceState(deviceId, episodes, { writeModAssignments, writeSnapshots });
            }
        },
    });

    return bacteriaStore.subscribe((instances) => {
        if (!instances) {
            committedTables.clear();
            committedSnapshots.clear();
            editedModDevices.clear();
            editedSnapshotDevices.clear();
            episodes.endAll();
            return;
        }

        for (const [deviceId, state] of Object.entries(instances)) {
            const previousMod = committedTables.get(deviceId);
            const previousSnaps = committedSnapshots.get(deviceId);
            committedTables.set(deviceId, state.patch.modAssignments);
            committedSnapshots.set(deviceId, state.patch.snapshots);

            const modChanged = previousMod !== undefined && previousMod !== state.patch.modAssignments;
            const snapsChanged = previousSnaps !== undefined && previousSnaps !== state.patch.snapshots;

            if (modChanged) {
                if (isBacteriaModAssignmentsDocumented(deviceId, state.patch.modAssignments)) {
                    editedModDevices.delete(deviceId);
                } else {
                    editedModDevices.add(deviceId);
                }
            } else if (
                editedModDevices.has(deviceId) &&
                isBacteriaModAssignmentsDocumented(deviceId, state.patch.modAssignments)
            ) {
                editedModDevices.delete(deviceId);
            }

            if (snapsChanged) {
                if (isBacteriaSnapshotsDocumented(deviceId, state.patch.snapshots)) {
                    editedSnapshotDevices.delete(deviceId);
                } else {
                    editedSnapshotDevices.add(deviceId);
                }
            } else if (
                editedSnapshotDevices.has(deviceId) &&
                isBacteriaSnapshotsDocumented(deviceId, state.patch.snapshots)
            ) {
                editedSnapshotDevices.delete(deviceId);
            }

            if (
                (modChanged && editedModDevices.has(deviceId)) ||
                (snapsChanged && editedSnapshotDevices.has(deviceId))
            ) {
                const writeModAssignments =
                    editedModDevices.has(deviceId) &&
                    !isBacteriaModAssignmentsDocumented(deviceId, state.patch.modAssignments);
                const writeSnapshots =
                    editedSnapshotDevices.has(deviceId) &&
                    !isBacteriaSnapshotsDocumented(deviceId, state.patch.snapshots);
                if (writeModAssignments || writeSnapshots) {
                    commitBacteriaDeviceState(deviceId, episodes, { writeModAssignments, writeSnapshots });
                }
            }
        }

        // Drop devices that are gone, so a device id reused by a later load is
        // treated as first sight again rather than compared against a stale state.
        for (const deviceId of committedTables.keys()) {
            if (!(deviceId in instances)) {
                committedTables.delete(deviceId);
                committedSnapshots.delete(deviceId);
                editedModDevices.delete(deviceId);
                editedSnapshotDevices.delete(deviceId);
                episodes.end(deviceId);
            }
        }
    });
}
