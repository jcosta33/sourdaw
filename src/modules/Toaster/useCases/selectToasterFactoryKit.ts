import { logger } from '#/infra/logger/appLogger';
import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { captureDevicePatchCommitValidation, getPlannedDevicePatchState } from '#/modules/Arrangement/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { toToasterKitState } from '../models/ToasterKitState';

import { getToasterPresetKit } from './getToasterPresetKit';
import { planFactoryPadTrackRenames } from './planFactoryPadTrackRenames';

export async function selectToasterFactoryKit(deviceId: string, presetId: string): Promise<void> {
    const kit = getToasterPresetKit(presetId);
    if (!kit) {
        return;
    }
    const owner = resolveEligibleDeviceWriteTarget(deviceId);
    if (owner.status !== 'eligible') {
        notifyUser('Could not load the kit. The Toaster track is frozen or no longer available.', 'warning');
        return;
    }
    const current = getPlannedDevicePatchState({ deviceId, trackId: owner.trackId, parameterIds: [] });
    if (current?.deviceType !== DEVICE_TYPE_IDS.toaster || current.frozen) {
        notifyUser('Could not load the kit. The Toaster track is frozen or no longer available.', 'warning');
        return;
    }
    const { trackId, deviceIds } = current;
    const before = current.state.deviceState;
    const replacement = toToasterKitState(kit);
    const after = { ...replacement, data: { ...before?.data, ...replacement.data } };
    if (jsonValuesEqual(before, after)) {
        return;
    }
    const authority = captureDevicePatchCommitValidation({
        trackId,
        deviceId,
        parameterIds: [],
        requireCurrentProjection: true,
    });
    if (!authority) {
        notifyUser('Could not load the kit while the project is changing.', 'warning');
        return;
    }
    const label = `Load ${kit.name}`;
    const renames = planFactoryPadTrackRenames(trackId, deviceId, before, kit);
    if (renames?.status === 'conflict') {
        notifyUser('Could not load the kit while the project is changing.', 'warning');
        return;
    }
    try {
        const result = await executeAppActionBatch(
            [
                {
                    type: 'setToasterFactoryKit',
                    payload: { deviceId, trackId, deviceIds: [...deviceIds], label, before, after },
                },
                ...(renames?.actions ?? []),
            ],
            {
                groupId: crypto.randomUUID(),
                groupLabel: label,
                source: 'manual',
                skipMacroRecording: true,
                shouldExecute: renames ? () => authority.isCurrent() && renames.isCurrent() : authority.isCurrent,
            }
        );
        if ('reason' in result) {
            notifyUser(`Could not load ${kit.name}. ${result.reason}`, 'warning');
        }
    } catch (error) {
        logger.error(new Error('Toaster factory kit selection failed', { cause: error }));
        notifyUser(`Could not load ${kit.name}.`, 'error');
    }
}
