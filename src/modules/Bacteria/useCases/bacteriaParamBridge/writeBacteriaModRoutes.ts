import { executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS } from '../../models/BacteriaFactoryPatchDeviceState';
import {
    fromBacteriaModAssignmentsState,
    toBacteriaModAssignmentsState,
} from '../../models/BacteriaModAssignmentsState';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { isSupportedBacteriaDeviceState } from '../../models/isSupportedBacteriaDeviceState';
import { getBacteriaState } from '../../stores/bacteriaStore';

import { readBacteriaFactoryPatchTarget } from './readBacteriaFactoryPatchTarget';

/** What a gesture makes of the saved table, or null when it has nothing to write. */
type RouteEdit = (saved: readonly BacteriaModAssignment[]) => BacteriaModAssignment[] | null;

const writes = new Map<string, Promise<void>>();

/** Never rejects, so a failed write does not block the one queued behind it. */
async function writeStep(deviceId: string, label: string, edit: RouteEdit): Promise<void> {
    const project = readBacteriaFactoryPatchTarget(deviceId, []);
    if (!project) {
        notifyUser('The Bacteria device is missing or cannot be changed.', 'warning');
        return;
    }
    const { deviceState } = project.state;
    if (!isSupportedBacteriaDeviceState(deviceState)) {
        notifyUser('This Bacteria device state version is unsupported. Routing was not saved.', 'warning');
        return;
    }
    const routes = edit(fromBacteriaModAssignmentsState(deviceState) ?? []);
    if (!routes) {
        return;
    }
    const replacement = toBacteriaModAssignmentsState(routes);
    const { name } = getBacteriaState(deviceId).patch;
    try {
        await executeUserAppAction(
            {
                type: 'setBacteriaFactoryPatch',
                payload: {
                    deviceId,
                    trackId: project.trackId,
                    deviceIds: project.deviceIds,
                    label,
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
        notifyUser(error instanceof Error ? error.message : 'Unable to change the Bacteria modulation', 'error');
    }
}

/**
 * Change the saved route table as one undo step. A device's changes run one after another, so that each reads
 * what the one before it saved.
 */
export function writeBacteriaModRoutes(deviceId: string, label: string, edit: RouteEdit): Promise<void> {
    const previous = writes.get(deviceId) ?? Promise.resolve();
    const next = previous.then(() => writeStep(deviceId, label, edit));
    writes.set(deviceId, next);
    return next;
}
