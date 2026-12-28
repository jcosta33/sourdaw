import { logger } from '#/infra/logger/appLogger';
import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { captureDevicePatchCommitValidation, getPlannedDevicePatchState } from '#/modules/Arrangement/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ToasterKit } from '../models/ToasterKit';
import { toToasterKitState } from '../models/ToasterKitState';

import { getToasterPresetKit } from './getToasterPresetKit';
import { planFactoryPadTrackRenames } from './planFactoryPadTrackRenames';

type FactoryKit = NonNullable<ReturnType<typeof getToasterPresetKit>>;
type KitTarget = NonNullable<ReturnType<typeof getPlannedDevicePatchState>>;

function notifyKitUnavailable(): void {
    notifyUser('Could not load the kit. The Toaster track is frozen or no longer available.', 'warning');
}

function notifyKitProjectChanging(): void {
    notifyUser('Could not load the kit while the project is changing.', 'warning');
}

function resolveKitTarget(deviceId: string): KitTarget | null {
    const owner = resolveEligibleDeviceWriteTarget(deviceId);
    if (owner.status !== 'eligible') {
        notifyKitUnavailable();
        return null;
    }
    const current = getPlannedDevicePatchState({ deviceId, trackId: owner.trackId, parameterIds: [] });
    if (!current) {
        notifyKitUnavailable();
        return null;
    }
    if (current.deviceType !== DEVICE_TYPE_IDS.toaster || current.frozen) {
        notifyKitUnavailable();
        return null;
    }
    return current;
}

function planKitAfter(before: KitTarget['state']['deviceState'], kit: FactoryKit) {
    const replacement = toToasterKitState(kit);
    const after = { ...replacement, data: { ...before?.data, ...replacement.data } };
    if (jsonValuesEqual(before, after)) {
        return null;
    }
    return after;
}

export async function selectToasterFactoryKit(deviceId: string, presetId: string): Promise<void> {
    const kit = getToasterPresetKit(presetId);
    if (!kit) {
        return;
    }
    const current = resolveKitTarget(deviceId);
    if (!current) {
        return;
    }
    const { trackId, deviceIds } = current;
    const before = current.state.deviceState;
    const after = planKitAfter(before, kit);
    if (!after) {
        return;
    }
    const authority = captureDevicePatchCommitValidation({
        trackId,
        deviceId,
        parameterIds: [],
        requireCurrentProjection: true,
    });
    if (!authority) {
        notifyKitProjectChanging();
        return;
    }
    const label = `Load ${kit.name}`;
    const renames = planFactoryPadTrackRenames(trackId, deviceId, before, kit);
    if (renames?.status === 'conflict') {
        notifyKitProjectChanging();
        return;
    }
    const actions: AppAction[] = [
        {
            type: 'setToasterFactoryKit',
            payload: { deviceId, trackId, deviceIds: [...deviceIds], label, before, after },
        },
    ];
    if (renames) {
        actions.push(...renames.actions);
    }
    let shouldExecute = authority.isCurrent;
    if (renames) {
        shouldExecute = () => authority.isCurrent() && renames.isCurrent();
    }
    try {
        const result = await executeAppActionBatch(actions, {
            groupId: crypto.randomUUID(),
            groupLabel: label,
            source: 'manual',
            skipMacroRecording: true,
            shouldExecute,
        });
        if ('reason' in result) {
            notifyUser(`Could not load ${kit.name}. ${result.reason}`, 'warning');
        }
    } catch (error) {
        logger.error(new Error('Toaster factory kit selection failed', { cause: error }));
        notifyUser(`Could not load ${kit.name}.`, 'error');
    }
}
