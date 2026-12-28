import { keptLinkedDeviceParameterValues } from '#/modules/Arrangement/useCases';
import {
    holdWebFallbackDeviceParam,
    isDeviceCarriedByNativeSession,
    updateDeviceParameters,
} from '#/modules/AudioEngine/useCases';

import type { RestoreAutomationBaseValueInput } from './restoreAutomationBaseValue';

export function reassertSurvivingCompoundAutomation({
    trackId,
    deviceId,
    sourceParamId,
    sourceValue,
    linkedValues,
    linkedRelease,
}: {
    trackId: string;
    deviceId: string;
    sourceParamId: string;
    sourceValue: number;
    linkedValues: NonNullable<ReturnType<typeof keptLinkedDeviceParameterValues>>;
    linkedRelease: NonNullable<RestoreAutomationBaseValueInput['linkedRelease']>;
}): void {
    const values: [string, number][] = [[sourceParamId, sourceValue]];
    const modulationLeaves: string[] = [];
    for (const linkedId of Object.keys(linkedValues)) {
        const active = linkedRelease.readValue(deviceId, linkedId);
        if (!active) {
            continue;
        }
        values.push([linkedId, active.value]);
        if (active.source === 'modulation') {
            modulationLeaves.push(linkedId);
        }
    }
    if (isDeviceCarriedByNativeSession(trackId, deviceId, 'signal-path')) {
        for (const [paramId, value] of values) {
            holdWebFallbackDeviceParam(trackId, deviceId, paramId, value);
        }
    } else {
        updateDeviceParameters(trackId, deviceId, values);
    }
    for (const paramId of modulationLeaves) {
        linkedRelease.recordModulation(deviceId, paramId);
    }
}
