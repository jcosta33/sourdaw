import { updateDeviceParameters } from '#/modules/AudioEngine/useCases';

import { reassertSurvivingCompoundAutomation } from './reassertSurvivingCompoundAutomation';

import type { keptLinkedDeviceParameterValues } from '#/modules/Arrangement/useCases';
import type { LinkedAutomationRelease } from './LinkedAutomationRelease';

type Input = {
    linkedRelease: LinkedAutomationRelease | undefined;
    trackId: string;
    deviceId: string;
    sourceParamId: string;
    delivered: number;
    linkedValues: NonNullable<ReturnType<typeof keptLinkedDeviceParameterValues>>;
};

function collectLinkedValues({ linkedRelease, deviceId, linkedValues }: Input): {
    values: [string, number][];
    modulationLeaves: string[];
} {
    const values: [string, number][] = [];
    const modulationLeaves: string[] = [];
    for (const [linkedId, entry] of Object.entries(linkedValues)) {
        const read = linkedRelease?.readValue(deviceId, linkedId);
        const value = read?.value ?? entry.value;
        if (read?.source === 'modulation') {
            modulationLeaves.push(linkedId);
        }
        if (value !== null) {
            values.push([linkedId, value]);
        }
    }
    return { values, modulationLeaves };
}

export function restoreCompoundAutomation(context: Input): void {
    const { linkedRelease, trackId, deviceId, sourceParamId, delivered, linkedValues } = context;
    const activeSource = linkedRelease?.readValue(deviceId, sourceParamId);
    if (activeSource !== undefined) {
        if (activeSource.source === 'automation' && linkedRelease) {
            reassertSurvivingCompoundAutomation({
                trackId,
                deviceId,
                sourceParamId,
                sourceValue: activeSource.value,
                linkedValues,
                linkedRelease,
            });
        }
        return;
    }
    const { values, modulationLeaves } = collectLinkedValues(context);
    updateDeviceParameters(trackId, deviceId, [[sourceParamId, delivered], ...values]);
    for (const linkedId of modulationLeaves) {
        linkedRelease?.recordModulation(deviceId, linkedId);
    }
}
