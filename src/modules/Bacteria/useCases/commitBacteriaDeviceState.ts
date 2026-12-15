import { type DeviceStateChunk, type DeviceStateValue, trackStore } from '#/modules/Arrangement/stores';
import { type createUserAppActionRefusalEpisodes } from '#/modules/Command/useCases';

import { toBacteriaModAssignmentsState } from '../models/BacteriaModAssignmentsState';
import { encodeBacteriaSnapshotsData } from '../models/BacteriaSnapshotsState';
import { type BacteriaState, bacteriaStore } from '../stores/bacteriaStore';

type CommitBacteriaDeviceStateOptions = {
    writeModAssignments: boolean;
    writeSnapshots: boolean;
};

function buildDeviceStateData(
    prior: DeviceStateChunk | undefined,
    state: BacteriaState,
    options: CommitBacteriaDeviceStateOptions
): Record<string, DeviceStateValue> {
    const updates: Record<string, DeviceStateValue> = {};
    if (options.writeModAssignments) {
        const encodedModAssignments = toBacteriaModAssignmentsState(state.patch.modAssignments).data.modAssignments;
        if (encodedModAssignments !== undefined) {
            updates.modAssignments = encodedModAssignments;
        }
    }
    if (options.writeSnapshots) {
        updates.snapshots = encodeBacteriaSnapshotsData(state.patch.snapshots);
    }
    if (prior?.version === 1) {
        return { ...prior.data, ...updates };
    }
    return updates;
}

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
    const data = buildDeviceStateData(device?.deviceState, state, options);

    void episodes.execute(
        deviceId,
        {
            type: 'setDeviceState',
            payload: { deviceId, state: { version: 1, data } },
        },
        { skipMacroRecording: true }
    );
}
