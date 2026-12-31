import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS } from '../../models/BacteriaFactoryPatchDeviceState';
import {
    fromBacteriaModAssignmentsState,
    rowsEqual,
    toBacteriaModAssignmentsState,
} from '../../models/BacteriaModAssignmentsState';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { getBacteriaState } from '../../stores/bacteriaStore';

import { readBacteriaFactoryPatchTarget } from './readBacteriaFactoryPatchTarget';

const removals = new Map<string, Promise<void>>();

const isSameRoute = (a: BacteriaModAssignment, b: BacteriaModAssignment): boolean => rowsEqual([a], [b]);

/** Never rejects, so a failed removal does not block the one queued behind it. */
async function writeRemoval(deviceId: string, route: BacteriaModAssignment, occurrence: number): Promise<void> {
    const project = readBacteriaFactoryPatchTarget(deviceId, []);
    if (!project) {
        notifyUser('The Bacteria device is missing or cannot be changed.', 'warning');
        return;
    }
    const { deviceState } = project.state;
    const saved = fromBacteriaModAssignmentsState(deviceState) ?? [];
    const places = saved.flatMap((row, place) => (isSameRoute(row, route) ? [place] : []));
    const removed = places[occurrence] ?? places.at(-1);
    if (removed === undefined) {
        return;
    }
    const replacement = toBacteriaModAssignmentsState(saved.filter((_, place) => place !== removed));
    const { name } = getBacteriaState(deviceId).patch;
    try {
        await executeUserAppAction(
            {
                type: 'setBacteriaFactoryPatch',
                payload: {
                    deviceId,
                    trackId: project.trackId,
                    deviceIds: project.deviceIds,
                    label: 'Remove Bacteria modulation',
                    before: { name, deviceState, parameterValues: {} },
                    after: {
                        name,
                        deviceState: { ...replacement, data: { ...deviceState?.data, ...replacement.data } },
                        parameterValues: {},
                    },
                    deviceStateDataKeys: BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS,
                },
            },
            { skipMacroRecording: true }
        );
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Unable to remove the Bacteria modulation', 'error');
    }
}

/** Remove the route shown at `index` from the saved table, as one undo step. */
export function removeBacteriaModAssignment(deviceId: string, index: number): Promise<void> {
    const shown = getBacteriaState(deviceId).patch.modAssignments;
    const route = shown[index];
    if (!route) {
        return Promise.resolve();
    }
    // Named by what it is: an earlier removal still on its way moves every later place.
    const occurrence = shown.slice(0, index).filter((row) => isSameRoute(row, route)).length;
    const previous = removals.get(deviceId) ?? Promise.resolve();
    const next = previous.then(() => writeRemoval(deviceId, route, occurrence));
    removals.set(deviceId, next);
    return next;
}
