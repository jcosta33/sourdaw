import { clampDeviceParameterValue, getValueWhenDeviceParameterIsAbsent } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type GrinderCommitOrigin, prepareGrinderCommit } from './grinderCommitOrigin';
import { paramBatcher } from './helpers';

type SetDeviceParameterPayload = Extract<
    Parameters<typeof executeUserAppAction>[0],
    { type: 'setDeviceParameter' }
>['payload'];

type ChoicePlan = {
    value: number;
    present: boolean;
    expectedValue: number | undefined;
};

function readEffectiveValue(saved: Record<string, number>, paramId: string): number | undefined {
    if (Object.hasOwn(saved, paramId)) {
        return saved[paramId];
    }
    return getValueWhenDeviceParameterIsAbsent({
        deviceType: DEVICE_TYPE_IDS.grinder,
        paramId,
        savedValues: saved,
    });
}

function planChoiceCommit(saved: Record<string, number>, paramId: string, rawValue: number): ChoicePlan | null {
    if (!Number.isFinite(rawValue)) {
        return null;
    }
    const value = clampDeviceParameterValue({
        deviceType: DEVICE_TYPE_IDS.grinder,
        paramId,
        value: rawValue,
    });
    const effective = readEffectiveValue(saved, paramId);
    if (effective !== undefined && Object.is(effective, value)) {
        return null;
    }
    const present = Object.hasOwn(saved, paramId);
    return {
        value,
        present,
        expectedValue: present ? saved[paramId] : undefined,
    };
}

function buildChoicePayload(origin: GrinderCommitOrigin, paramId: string, plan: ChoicePlan): SetDeviceParameterPayload {
    const payload: SetDeviceParameterPayload = {
        deviceId: origin.deviceId,
        paramId,
        value: plan.value,
        expectedTrackId: origin.trackId,
        expectedDeviceType: DEVICE_TYPE_IDS.grinder,
        expectedDeviceIds: origin.deviceIds,
        expectedTrackFrozen: origin.frozen,
        expectedValuePresent: plan.present,
        automationRecordingPolicy: 'suppressed',
    };
    if (plan.present) {
        payload.expectedValue = plan.expectedValue;
    }
    return payload;
}

function cancelQueuedChoiceKeys(deviceId: string, paramId: string): void {
    paramBatcher.cancel(`${deviceId}:${paramId}`);
    if (paramId === 'engineMode') {
        paramBatcher.cancel(`${deviceId}:neuralEnabled`);
    }
}

async function executeChoiceCommit(
    origin: GrinderCommitOrigin,
    matchesCurrent: () => unknown,
    paramId: string,
    plan: ChoicePlan
): Promise<void> {
    cancelQueuedChoiceKeys(origin.deviceId, paramId);
    const runtime = captureDeviceParameterRuntimeWriteAuthority(origin.trackId, origin.deviceId, paramId);
    try {
        await executeUserAppAction(
            {
                type: 'setDeviceParameter',
                payload: buildChoicePayload(origin, paramId, plan),
            },
            {
                shouldExecute: () => matchesCurrent() !== undefined && runtime.canCommit(),
                shouldCommit: () => matchesCurrent() !== undefined && runtime.canCommit(),
                deviceParameterRuntimeAuthority: {
                    trackId: origin.trackId,
                    deviceId: origin.deviceId,
                    paramId,
                    owner: runtime.owner,
                    isCurrent: () => matchesCurrent() !== undefined && runtime.canCommit(),
                },
            }
        );
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Grinder parameter change failed', 'error');
    } finally {
        runtime.release();
    }
}

/**
 * Commit a discrete switch or choice as one guarded, per-device serialized undo step.
 */
export function commitGrinderChoice(deviceId: string, paramId: string, value: number): Promise<void> {
    const context = prepareGrinderCommit(deviceId);
    if (!context) {
        return Promise.resolve();
    }

    cancelQueuedChoiceKeys(deviceId, paramId);

    let initialPlan: ChoicePlan | null = null;
    if (!context.hasPending()) {
        initialPlan = planChoiceCommit(context.device.parameterValues, paramId, value);
        if (!initialPlan) {
            return Promise.resolve();
        }
    }

    return context.runSerialized(async (hadPending) => {
        let plan = initialPlan;
        if (hadPending) {
            const currentDevice = context.matchesCurrent();
            if (!currentDevice) {
                return;
            }
            plan = planChoiceCommit(currentDevice.parameterValues, paramId, value);
        }
        if (!plan) {
            return;
        }
        await executeChoiceCommit(context.origin, context.matchesCurrent, paramId, plan);
    });
}
