import { logger } from '#/infra/logger/appLogger';
import { createUserAppActionRefusalEpisodes } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type BacteriaModAssignment, type BacteriaSnapshot } from '../models/BacteriaPatch';
import { type BacteriaState, bacteriaStore } from '../stores/bacteriaStore';

import { commitBacteriaDeviceState } from './commitBacteriaDeviceState';
import { isBacteriaModAssignmentsDocumented } from './isBacteriaModAssignmentsDocumented';
import { isBacteriaSnapshotsDocumented } from './isBacteriaSnapshotsDocumented';

function syncFieldEditState<TValue>(input: {
    deviceId: string;
    current: TValue;
    committed: Map<string, TValue>;
    edited: Set<string>;
    isDocumented: (deviceId: string, value: TValue) => boolean;
}): boolean {
    const { deviceId, current, committed, edited, isDocumented } = input;
    const previous = committed.get(deviceId);
    committed.set(deviceId, current);
    if (previous === undefined) {
        return false;
    }

    const changed = previous !== current;
    if (changed) {
        if (isDocumented(deviceId, current)) {
            edited.delete(deviceId);
        } else {
            edited.add(deviceId);
        }
    } else if (edited.has(deviceId) && isDocumented(deviceId, current)) {
        edited.delete(deviceId);
    }

    return changed && edited.has(deviceId);
}

function resolveWriteFlags(
    deviceId: string,
    state: BacteriaState,
    editedModDevices: ReadonlySet<string>,
    editedSnapshotDevices: ReadonlySet<string>
): { writeModAssignments: boolean; writeSnapshots: boolean } {
    return {
        writeModAssignments:
            editedModDevices.has(deviceId) && !isBacteriaModAssignmentsDocumented(deviceId, state.patch.modAssignments),
        writeSnapshots:
            editedSnapshotDevices.has(deviceId) && !isBacteriaSnapshotsDocumented(deviceId, state.patch.snapshots),
    };
}

async function dispatchCommit(input: {
    deviceId: string;
    episodes: ReturnType<typeof createUserAppActionRefusalEpisodes>;
    flags: { writeModAssignments: boolean; writeSnapshots: boolean };
    editedModDevices: Set<string>;
    editedSnapshotDevices: Set<string>;
}): Promise<void> {
    const { deviceId, episodes, flags, editedModDevices, editedSnapshotDevices } = input;
    try {
        const outcome = await commitBacteriaDeviceState(deviceId, episodes, flags);
        if (outcome !== 'committed') {
            return;
        }
        const latest = bacteriaStore.value?.[deviceId];
        if (
            flags.writeModAssignments &&
            (!latest || isBacteriaModAssignmentsDocumented(deviceId, latest.patch.modAssignments))
        ) {
            editedModDevices.delete(deviceId);
        }
        if (flags.writeSnapshots && (!latest || isBacteriaSnapshotsDocumented(deviceId, latest.patch.snapshots))) {
            editedSnapshotDevices.delete(deviceId);
        }
    } catch (error) {
        logger.error('Failed to persist Bacteria device state', error);
        notifyUser(error instanceof Error ? error.message : 'Failed to save Bacteria device state.', 'error');
    }
}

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
            const flags = resolveWriteFlags(deviceId, state, editedModDevices, editedSnapshotDevices);
            if (!flags.writeModAssignments) {
                editedModDevices.delete(deviceId);
            }
            if (!flags.writeSnapshots) {
                editedSnapshotDevices.delete(deviceId);
            }
            if (flags.writeModAssignments || flags.writeSnapshots) {
                void dispatchCommit({ deviceId, episodes, flags, editedModDevices, editedSnapshotDevices });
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
            const shouldWriteMod = syncFieldEditState({
                deviceId,
                current: state.patch.modAssignments,
                committed: committedTables,
                edited: editedModDevices,
                isDocumented: isBacteriaModAssignmentsDocumented,
            });
            const shouldWriteSnaps = syncFieldEditState({
                deviceId,
                current: state.patch.snapshots,
                committed: committedSnapshots,
                edited: editedSnapshotDevices,
                isDocumented: isBacteriaSnapshotsDocumented,
            });

            if (shouldWriteMod || shouldWriteSnaps) {
                const flags = resolveWriteFlags(deviceId, state, editedModDevices, editedSnapshotDevices);
                if (flags.writeModAssignments || flags.writeSnapshots) {
                    void dispatchCommit({ deviceId, episodes, flags, editedModDevices, editedSnapshotDevices });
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
