import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { holdWebFallbackDeviceParam, updateDevicePatch } from '#/modules/AudioEngine/useCases';

import { type BacteriaFactoryPatchAction } from '../../events/bacteriaAppActions';
import { replayCrossovers } from '../../models/BacteriaCrossovers';
import { resolveBacteriaFactoryPatchDeviceStateDataKeys } from '../../models/BacteriaFactoryPatchDeviceState';
import { fromBacteriaModAssignmentsState } from '../../models/BacteriaModAssignmentsState';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { mapBacteriaModAssignments } from '../../models/BacteriaModulationIds';
import { hydrateBacteriaPatchFromProject } from '../hydrateBacteriaPatchFromProject';

import { bacteriaFactoryParameters } from './bacteriaFactoryParameters';
import { paramBatcher } from './helpers';

/** The routing table the write owns, or none when the write leaves the device's table as it stands. */
function ownedRows(payload: BacteriaFactoryPatchAction['payload']): BacteriaModAssignment[] | undefined {
    if (resolveBacteriaFactoryPatchDeviceStateDataKeys(payload.deviceStateDataKeys).length === 0) {
        return undefined;
    }
    return fromBacteriaModAssignmentsState(payload.after.deviceState) ?? [];
}

/** Reconcile a still-current, published factory write through the existing carriers. */
export function reconcileBacteriaFactoryPatch(payload: BacteriaFactoryPatchAction['payload']): void {
    const { trackId, deviceId, before, after } = payload;
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible' || target.trackId !== trackId) {
        return;
    }
    const devices = trackStore.value?.tracks.flatMap((track) => track.devices) ?? [];
    const saved = devices.find((device) => device.id === deviceId)?.parameterValues ?? {};
    const values = {
        ...bacteriaFactoryParameters.replayValues(before.parameterValues, after.parameterValues),
        ...replayCrossovers(saved, before.parameterValues),
    };
    const rows = ownedRows(payload);
    for (const [key, value] of Object.entries(values)) {
        paramBatcher.cancel(`${deviceId}:${key}`);
        holdWebFallbackDeviceParam(trackId, deviceId, key, value);
    }
    const mapped = rows && mapBacteriaModAssignments(rows);
    const patch = mapped ? { ...values, modAssignments: mapped } : values;
    updateDevicePatch(trackId, deviceId, patch);
    hydrateBacteriaPatchFromProject(deviceId, { name: after.name, parameterValues: values, modAssignments: rows });
}
