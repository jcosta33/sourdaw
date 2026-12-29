import { inject } from '#/infra/di/inject';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { isSupportedBacteriaDeviceState } from '../../models/isSupportedBacteriaDeviceState';
import { getBacteriaState, setBacteriaModAssignments } from '../../stores/bacteriaStore';
import { ownsPendingBacteriaField } from '../bacteriaPendingFieldBaselines';
import { captureBacteriaDeviceIncarnation } from '../captureBacteriaDeviceIncarnation';
import { findProjectDeviceState } from '../findProjectDeviceState';
import { isBacteriaModAssignmentsDocumented } from '../isBacteriaModAssignmentsDocumented';
import { isBacteriaPatchHydratedFromCurrentProject } from '../isBacteriaPatchHydratedFromCurrentProject';
import { isReliableBacteriaFieldBaseline } from '../isReliableBacteriaFieldBaseline';

import { bacteriaParamBridgeDependencies } from './bacteriaParamBridgeDependencies';
import { pushBacteriaModAssignmentsToEngine } from './pushBacteriaModAssignmentsToEngine';

/**
 * Replace the device's whole modulation-assignment routing.
 *
 * Every UI gesture that changes the table — the dock's add and remove, undo,
 * redo, a preset load — arrives here, because the engine's assignment table has
 * no per-entry removal: its side is a wholesale replacement (clear-then-re-add
 * inside the worklet), so the store and the engine always describe the same
 * routing after one call. The table leaves through the patch door
 * ({@link pushBacteriaModAssignmentsToEngine}) rather than the scalar
 * `(paramId, value)` door, which cannot express a structured row.
 */
export const setBacteriaModAssignmentsWithAudio = inject(bacteriaParamBridgeDependencies)(({
    resolveEligibleDeviceWriteTarget: resolveEligibleDeviceWriteTargetFn,
}) => {
    return function setBacteriaModAssignmentsWithAudio(deviceId: string, assignments: BacteriaModAssignment[]): void {
        const target = resolveEligibleDeviceWriteTargetFn(deviceId);
        if (target.status !== 'eligible') {
            return;
        }

        if (!isSupportedBacteriaDeviceState(findProjectDeviceState(deviceId))) {
            notifyUser('This Bacteria device state version is unsupported. Routing was not saved.', 'warning');
            return;
        }
        if (
            !isBacteriaPatchHydratedFromCurrentProject(deviceId) ||
            !isReliableBacteriaFieldBaseline(deviceId) ||
            (!isBacteriaModAssignmentsDocumented(deviceId, getBacteriaState(deviceId).patch.modAssignments) &&
                !ownsPendingBacteriaField(
                    deviceId,
                    'modAssignments',
                    getBacteriaState(deviceId).patch.modAssignments
                )) ||
            !captureBacteriaDeviceIncarnation(deviceId)
        ) {
            notifyUser('Bacteria routing cannot be saved until the device state is loaded.', 'warning');
            return;
        }

        setBacteriaModAssignments(deviceId, assignments);
        pushBacteriaModAssignmentsToEngine(deviceId, assignments);
    };
});
