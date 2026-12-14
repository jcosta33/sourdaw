import { type DeviceStateValue, trackStore } from '#/modules/Arrangement/stores';
import { type createUserAppActionRefusalEpisodes } from '#/modules/Command/useCases';

import { toBacteriaModAssignmentsState } from '../models/BacteriaModAssignmentsState';
import { encodeBacteriaSnapshotsData } from '../models/BacteriaSnapshotsState';
import { bacteriaStore } from '../stores/bacteriaStore';

type CommitBacteriaDeviceStateOptions = {
    writeModAssignments: boolean;
    writeSnapshots: boolean;
};

/**
 * Mirror selected fields (`modAssignments`, `snapshots`) of a device's live
 * session patch into its `deviceState` chunk in project truth while preserving
 * all sibling keys already stored there (such as `exportMetadata` or the field
 * not written in this call).
 */
export function commitBacteriaDeviceState(
    deviceId: string,
    episodes: ReturnType<typeof createUserAppActionRefusalEpisodes>,
    options: CommitBacteriaDeviceStateOptions
): void {
    const state = bacteriaStore.value?.[deviceId];
    if (!state || (!options.writeModAssignments && !options.writeSnapshots)) {
        return;
    }

    const device = trackStore.value?.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    const prior = device?.deviceState;
    const data: Record<string, DeviceStateValue> = prior?.version === 1 ? { ...prior.data } : {};

    if (options.writeModAssignments) {
        data.modAssignments = toBacteriaModAssignmentsState(state.patch.modAssignments).data
            .modAssignments as DeviceStateValue;
    }
    if (options.writeSnapshots) {
        data.snapshots = encodeBacteriaSnapshotsData(state.patch.snapshots);
    }

    void episodes.execute(
        deviceId,
        {
            type: 'setDeviceState',
            payload: { deviceId, state: { version: 1, data } },
        },
        { skipMacroRecording: true }
    );
}

/**
 * Mirror a device's live modulation-routing table into project truth.
 *
 * `bacteriaStore` is the session store the panel and the worklet share; it is
 * not project truth and is wiped on every project load. This is the one place
 * the table crosses into the document, and it goes through `executeAppAction`
 * so it rides the same CRDT transaction, persistence and collaboration sync as
 * every other project edit, rather than being captured only at save time,
 * which would lose a routing to any reload the user did not explicitly save
 * first.
 *
 * Fire-and-forget by design: routing edits are UI-rate and already applied to
 * the store and the engine by the time this runs, so a caller that awaited it
 * would stall on a document write. A no-op when the device is gone from
 * project truth. A refused project (repair required, brief locked) keeps the
 * edit in the session and tells the user once per device through `episodes`,
 * not once per routing change.
 */
export function commitBacteriaModAssignments(
    deviceId: string,
    episodes: ReturnType<typeof createUserAppActionRefusalEpisodes>
): void {
    commitBacteriaDeviceState(deviceId, episodes, { writeModAssignments: true, writeSnapshots: false });
}
