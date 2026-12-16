import { type DeviceStateChunk, type DeviceStateValue } from '#/modules/Arrangement/stores';
import { type createUserAppActionRefusalEpisodes, type UserAppActionOutcome } from '#/modules/Command/useCases';

import { BACTERIA_DEVICE_STATE_VERSION, toBacteriaModAssignmentsState } from '../models/BacteriaModAssignmentsState';
import { toBacteriaSnapshotsState } from '../models/BacteriaSnapshotsState';
import { type BacteriaState, bacteriaStore } from '../stores/bacteriaStore';

import { findProjectDeviceState } from './findProjectDeviceState';

type CommitBacteriaDeviceStateOptions = {
    writeModAssignments: boolean;
    writeSnapshots: boolean;
};

function buildDeviceStateChunk(
    prior: DeviceStateChunk | undefined,
    state: BacteriaState,
    options: CommitBacteriaDeviceStateOptions
): DeviceStateChunk {
    let data: Record<string, DeviceStateValue> = prior?.version === BACTERIA_DEVICE_STATE_VERSION ? prior.data : {};
    if (options.writeModAssignments) {
        data = toBacteriaModAssignmentsState(state.patch.modAssignments, data).data;
    }
    if (options.writeSnapshots) {
        data = toBacteriaSnapshotsState(state.patch.snapshots, data).data;
    }
    return { version: BACTERIA_DEVICE_STATE_VERSION, data };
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
): Promise<UserAppActionOutcome> {
    const state = bacteriaStore.value?.[deviceId];
    if (!state || (!options.writeModAssignments && !options.writeSnapshots)) {
        return Promise.resolve('skipped');
    }

    const chunk = buildDeviceStateChunk(findProjectDeviceState(deviceId), state, options);

    return episodes.execute(
        deviceId,
        {
            type: 'setDeviceState',
            payload: { deviceId, state: chunk },
        },
        { skipMacroRecording: true }
    );
}
