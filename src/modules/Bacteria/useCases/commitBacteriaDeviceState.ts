import { type DeviceStateChunk, type DeviceStateValue, trackStore } from '#/modules/Arrangement/stores';
import { type createUserAppActionRefusalEpisodes, isAppActionConflictError } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/stores';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { BACTERIA_DEVICE_STATE_VERSION, toBacteriaModAssignmentsState } from '../models/BacteriaModAssignmentsState';
import { toBacteriaSnapshotsState } from '../models/BacteriaSnapshotsState';
import { isSupportedBacteriaDeviceState } from '../models/isSupportedBacteriaDeviceState';
import {
    type BacteriaState,
    bacteriaStore,
    isBacteriaPatchHydrated,
    markBacteriaPatchHydrated,
} from '../stores/bacteriaStore';

import { findProjectDeviceState } from './findProjectDeviceState';
import { findPublishedDeviceTrack } from './findPublishedDeviceTrack';

type CommitBacteriaDeviceStateOptions = {
    writeModAssignments: boolean;
    writeSnapshots: boolean;
    isSameIncarnation: () => boolean;
};

type CommitOutcome = Awaited<ReturnType<ReturnType<typeof createUserAppActionRefusalEpisodes>['execute']>> | 'retry';

type DispatchedTrack = { id: string; frozen: boolean; deviceIds: string[] };

function classifyPublishedConflict(
    deviceId: string,
    prior: DeviceStateChunk | undefined,
    track: DispatchedTrack
): 'skipped' | 'retry' | undefined {
    const publishedTrack = findPublishedDeviceTrack(deviceId);
    if (
        !publishedTrack ||
        publishedTrack.id !== track.id ||
        publishedTrack.frozen !== track.frozen ||
        publishedTrack.frozen
    ) {
        return undefined;
    }
    const device = publishedTrack.devices.find((candidate) => candidate.id === deviceId);
    if (device?.type !== 'bacteria') {
        return undefined;
    }
    if (!valuesEqual(device.deviceState, prior)) {
        return 'skipped';
    }
    if (
        !valuesEqual(
            publishedTrack.devices.map((candidate) => candidate.id),
            track.deviceIds
        )
    ) {
        return 'retry';
    }
    return undefined;
}

function buildDeviceStateChunk(
    prior: DeviceStateChunk | undefined,
    state: BacteriaState,
    options: CommitBacteriaDeviceStateOptions
): DeviceStateChunk {
    let data: Record<string, DeviceStateValue> =
        prior?.version === BACTERIA_DEVICE_STATE_VERSION && isRecord(prior.data) ? prior.data : {};
    if (options.writeModAssignments) {
        data = toBacteriaModAssignmentsState(state.patch.modAssignments, data).data;
    }
    if (options.writeSnapshots) {
        data = toBacteriaSnapshotsState(state.patch.snapshots, data).data;
    }
    return { version: BACTERIA_DEVICE_STATE_VERSION, data };
}

function isCommitStateCurrent(input: {
    deviceId: string;
    projectRoot: ReturnType<typeof captureProjectRootIdentity>;
    options: CommitBacteriaDeviceStateOptions;
    expectedModAssignments: BacteriaState['patch']['modAssignments'];
    expectedSnapshots: BacteriaState['patch']['snapshots'];
}): boolean {
    const { deviceId, projectRoot, options, expectedModAssignments, expectedSnapshots } = input;
    if (captureProjectRootIdentity() !== projectRoot || !options.isSameIncarnation()) {
        return false;
    }
    const liveState = bacteriaStore.value?.[deviceId];
    if (!liveState) {
        return false;
    }
    if (options.writeModAssignments && liveState.patch.modAssignments !== expectedModAssignments) {
        return false;
    }
    if (options.writeSnapshots && liveState.patch.snapshots !== expectedSnapshots) {
        return false;
    }
    return (trackStore.value?.tracks ?? []).some((track) => track.devices.some((device) => device.id === deviceId));
}

async function dispatchBacteriaDeviceState(input: {
    deviceId: string;
    episodes: ReturnType<typeof createUserAppActionRefusalEpisodes>;
    options: CommitBacteriaDeviceStateOptions;
    projectRoot: ReturnType<typeof captureProjectRootIdentity>;
    priorDeviceState: DeviceStateChunk | undefined;
    track: DispatchedTrack;
    chunk: DeviceStateChunk;
    isLiveStateCurrent: () => boolean;
}): Promise<CommitOutcome> {
    const { deviceId, episodes, options, projectRoot, priorDeviceState, track, chunk, isLiveStateCurrent } = input;
    let outcome: CommitOutcome;
    try {
        outcome = await episodes.execute(
            deviceId,
            {
                type: 'setDeviceState',
                payload: {
                    deviceId,
                    state: chunk,
                    precondition: {
                        trackId: track.id,
                        version: BACTERIA_DEVICE_STATE_VERSION,
                        before: priorDeviceState ?? null,
                    },
                },
            },
            {
                skipMacroRecording: true,
                shouldExecute: () =>
                    isLiveStateCurrent() && valuesEqual(findProjectDeviceState(deviceId), priorDeviceState),
                shouldCommit: isLiveStateCurrent,
            }
        );
    } catch (error) {
        if (
            isAppActionConflictError(error) &&
            captureProjectRootIdentity() === projectRoot &&
            options.isSameIncarnation()
        ) {
            const outcome = classifyPublishedConflict(deviceId, priorDeviceState, track);
            if (outcome) {
                return outcome;
            }
        }
        throw error;
    }
    if (outcome === 'committed' && captureProjectRootIdentity() === projectRoot && isBacteriaPatchHydrated(deviceId)) {
        markBacteriaPatchHydrated(deviceId, chunk);
    }
    return outcome;
}

/**
 * Mirror selected fields (`modAssignments`, `snapshots`) of a device's live
 * session patch into its `deviceState` chunk in project truth while preserving
 * all sibling keys already stored there (such as `exportMetadata` or the field
 * not written in this call).
 */
export async function commitBacteriaDeviceState(
    deviceId: string,
    episodes: ReturnType<typeof createUserAppActionRefusalEpisodes>,
    options: CommitBacteriaDeviceStateOptions
): Promise<CommitOutcome> {
    const state = bacteriaStore.value?.[deviceId];
    if (!state || (!options.writeModAssignments && !options.writeSnapshots) || !options.isSameIncarnation()) {
        return Promise.resolve('skipped');
    }

    const expectedModAssignments = state.patch.modAssignments;
    const expectedSnapshots = state.patch.snapshots;

    const projectRoot = captureProjectRootIdentity();
    const priorDeviceState = findProjectDeviceState(deviceId);
    if (!isSupportedBacteriaDeviceState(priorDeviceState)) {
        return 'skipped';
    }
    const chunk = buildDeviceStateChunk(priorDeviceState, state, options);
    const track = trackStore.value?.tracks.find((owner) => owner.devices.some((device) => device.id === deviceId));
    if (!track) {
        return 'skipped';
    }
    const dispatchedTrack = {
        id: track.id,
        frozen: track.frozen,
        deviceIds: track.devices.map((device) => device.id),
    };
    function isLiveStateCurrent(): boolean {
        return isCommitStateCurrent({ deviceId, projectRoot, options, expectedModAssignments, expectedSnapshots });
    }

    return dispatchBacteriaDeviceState({
        deviceId,
        episodes,
        options,
        projectRoot,
        priorDeviceState,
        track: dispatchedTrack,
        chunk,
        isLiveStateCurrent,
    });
}
