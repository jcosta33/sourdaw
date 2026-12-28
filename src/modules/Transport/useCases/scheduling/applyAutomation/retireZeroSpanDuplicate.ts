import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { automationState } from './automationState';
import { deviceAcceptsAutomationParameter } from './deviceAcceptsAutomationParameter';
import { readAppliedAutomationValue } from './readAppliedAutomationValue';
import { restoreAutomationBaseValue, type RestoreAutomationBaseValueInput } from './restoreAutomationBaseValue';

import type { trackStore } from '#/modules/Arrangement/stores';
import type { automationStore } from '#/modules/Automation/stores';

export function retireZeroSpanDuplicate({
    lane,
    track,
    readsCompensatedClock,
    landTime,
    linkedRelease,
}: {
    lane: NonNullable<typeof automationStore.value>['lanes'][number];
    track: NonNullable<typeof trackStore.value>['tracks'][number];
    readsCompensatedClock: boolean;
    landTime: () => number;
    linkedRelease: NonNullable<RestoreAutomationBaseValueInput['linkedRelease']>;
}): void {
    const wasDriving = automationState.drivingLanes.delete(lane.id);
    automationState.pluginParamSlew.delete(lane.id);
    if (!wasDriving || !readsCompensatedClock) {
        return;
    }
    const index = resolveDeviceAutomationTargetIndex(lane.parameterId, track.devices, deviceAcceptsAutomationParameter);
    const paramId = getDeviceAutomationParameterId(lane.parameterId);
    const device = track.devices[index];
    if (!device || !paramId) {
        return;
    }
    linkedRelease.defer(() => {
        if (!readAppliedAutomationValue(device.id, paramId)) {
            return;
        }
        restoreAutomationBaseValue({
            lane,
            track,
            landTime: landTime(),
            linkedRelease: { ...linkedRelease, defer: (restore) => restore() },
        });
    });
}
