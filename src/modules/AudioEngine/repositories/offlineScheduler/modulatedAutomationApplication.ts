import { createExportError } from '../../errors/ExportError';
import { clampRenderFrameCount } from '../clampRenderFrameCount';

import {
    automationModulation,
    type ModulatedAutomationStream,
    type OfflineModulatorPlan,
} from './automationModulation';
import {
    type OfflineDeviceAutomationLaw,
    type ScheduleTrackAutomationDeviceEntry,
} from './automationSchedulingContract';
import { type ScheduleCall } from './makeOfflineFrameScheduler';

type ApplyModulatedAutomationGroupsInput = {
    modulatorPlansByGroup: Map<string, OfflineModulatorPlan[]>;
    deviceUnitStreamsByKey: Map<string, ModulatedAutomationStream[]>;
    deviceEntries: ScheduleTrackAutomationDeviceEntry[];
    scheduleFrame: ScheduleCall | undefined;
    durationSeconds: number;
    sampleRate: number;
    slewTickSeconds: number;
    projectSecondsToBeat: ((seconds: number) => number) | undefined;
    compensationDelaySec: number;
    deviceParameterLaw: OfflineDeviceAutomationLaw;
};

type ScheduleModulatedForKeyInput = ApplyModulatedAutomationGroupsInput & {
    deviceEntryById: Map<string, ScheduleTrackAutomationDeviceEntry>;
    key: string;
};

export function applyModulatedAutomationGroups(input: ApplyModulatedAutomationGroupsInput): void {
    // Compose each device-unit group once, then fan out actual terminal writes
    // through the binding. Without lanes, each mapping uses its persisted base.
    const deviceEntryById = new Map(input.deviceEntries.map((entry) => [entry.deviceId, entry]));
    for (const key of input.modulatorPlansByGroup.keys()) {
        scheduleModulatedForKey({ ...input, deviceEntryById, key });
    }
}

function scheduleModulatedForKey(input: ScheduleModulatedForKeyInput): void {
    const plans = input.modulatorPlansByGroup.get(input.key);
    if (!plans || plans.length === 0) {
        return;
    }
    const firstPlan = plans[0];
    if (!firstPlan) {
        return;
    }
    const entry = input.deviceEntryById.get(firstPlan.deviceId);
    const binding = entry?.strategy.resolveOfflineAutomation(firstPlan.parameterId);
    if (!entry || !binding) {
        return;
    }
    if (!input.projectSecondsToBeat) {
        throw createExportError('Offline seconds-to-beat projection is not configured');
    }
    automationModulation.scheduleModulatedGroup({
        plans,
        binding,
        streams: input.deviceUnitStreamsByKey.get(input.key) ?? [],
        scheduleFrame: input.scheduleFrame,
        renderFrames: clampRenderFrameCount({ durationSeconds: input.durationSeconds, sampleRate: input.sampleRate }),
        durationSeconds: input.durationSeconds,
        slewTickSeconds: input.slewTickSeconds,
        projectSecondsToBeat: input.projectSecondsToBeat,
        sampleRate: input.sampleRate,
        compensationDelaySec: input.compensationDelaySec,
        clampStep: (value) =>
            input.deviceParameterLaw.clampValue({
                deviceId: firstPlan.deviceId,
                deviceType: firstPlan.deviceType,
                paramId: firstPlan.parameterId,
                value,
            }),
        quantiseEmit: (value) =>
            input.deviceParameterLaw.quantiseValue({
                deviceId: firstPlan.deviceId,
                deviceType: firstPlan.deviceType,
                paramId: firstPlan.parameterId,
                value,
            }),
    });
}
