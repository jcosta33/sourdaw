import { updateDeviceParameters } from '#/modules/AudioEngine/useCases';

import { reassertSurvivingCompoundAutomation } from './reassertSurvivingCompoundAutomation';

import type { keptLinkedDeviceParameterValues } from '#/modules/Arrangement/useCases';
import type { RestoreAutomationBaseValueInput } from './restoreAutomationBaseValue';

type Input = {
    input: RestoreAutomationBaseValueInput;
    trackId: string;
    deviceId: string;
    sourceParamId: string;
    delivered: number;
    linkedValues: NonNullable<ReturnType<typeof keptLinkedDeviceParameterValues>>;
};

function collectLinkedValues({ input, deviceId, linkedValues }: Input): {
    values: [string, number][];
    modulationLeaves: string[];
} {
    const values: [string, number][] = [];
    const modulationLeaves: string[] = [];
    for (const [linkedId, entry] of Object.entries(linkedValues)) {
        const read = input.linkedRelease?.readValue(deviceId, linkedId);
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
    const { input, trackId, deviceId, sourceParamId, delivered, linkedValues } = context;
    const activeSource = input.linkedRelease?.readValue(deviceId, sourceParamId);
    if (activeSource !== undefined) {
        if (input.compoundOnly && activeSource.source === 'automation') {
            reassertSurvivingCompoundAutomation({
                trackId,
                deviceId,
                sourceParamId,
                sourceValue: activeSource.value,
                linkedValues,
                linkedRelease: input.linkedRelease,
            });
        }
        return;
    }
    const { values, modulationLeaves } = collectLinkedValues(context);
    updateDeviceParameters(trackId, deviceId, [[sourceParamId, delivered], ...values]);
    for (const linkedId of modulationLeaves) {
        input.linkedRelease?.recordModulation(deviceId, linkedId);
    }
}
