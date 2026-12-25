import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { clampDeviceParameterValue, getAutomationDeviceDescriptor } from '#/modules/Arrangement/useCases';
import { addAutomationLane, getSendAutomationBusId } from '#/modules/Automation/useCases';
import { executeUserAppActionBatch } from '#/modules/Command/useCases';
import {
    createDeviceAutomationTargetId,
    getDeviceAutomationParameterId,
    resolveDeviceAutomationTargetIndex,
} from '#/utils/automationDeviceTarget';
import { type AppAction } from '#/utils/handlerContract';

type BuildMissingBuiltinBaseValueInput = {
    trackId: string;
    parameterId: string;
    track?: Track;
};

function isAutomatableParameter(device: { type: string; externalInstanceId?: string }, paramId: string): boolean {
    const descriptor = getAutomationDeviceDescriptor(device.type, device.externalInstanceId);
    return descriptor?.parameters.some((param) => param.id === paramId && param.automatable) ?? false;
}

function resolveBuiltinDeviceTarget(targetTrack: Track, parameterId: string) {
    const deviceIndex = resolveDeviceAutomationTargetIndex(
        parameterId,
        targetTrack.devices,
        (candidate, candidateParamId) =>
            createDeviceAutomationTargetId(candidate.id, candidateParamId) === parameterId &&
            isAutomatableParameter(candidate, candidateParamId)
    );
    if (deviceIndex < 0) {
        return null;
    }

    const device = targetTrack.devices[deviceIndex];
    const paramId = getDeviceAutomationParameterId(parameterId);
    if (!device || !paramId || device.externalInstanceId !== undefined) {
        return null;
    }

    return { device, paramId };
}

function resolveMissingBuiltinDefaultValue(device: Track['devices'][number], paramId: string): number | null {
    const parameter = getAutomationDeviceDescriptor(device.type)?.parameters.find(
        (candidate) => candidate.id === paramId && candidate.automatable
    );
    if (!parameter || !Number.isFinite(parameter.defaultValue)) {
        return null;
    }
    return clampDeviceParameterValue({ deviceType: device.type, paramId, value: parameter.defaultValue });
}

/**
 * Returns a suppressed `setDeviceParameter` action seeding a built-in device's
 * declared default value when an automation target omits its key in
 * `device.parameterValues`. Returns `null` for non-device targets, external
 * plugins, ambiguous targets, or parameters that already store a finite value.
 */
export function buildMissingBuiltinBaseValueAction({
    trackId,
    parameterId,
    track,
}: BuildMissingBuiltinBaseValueInput): Extract<AppAction, { type: 'setDeviceParameter' }> | null {
    if (parameterId === 'gain' || parameterId === 'pan' || getSendAutomationBusId(parameterId) !== null) {
        return null;
    }

    const targetTrack = track ?? trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!targetTrack) {
        return null;
    }

    const target = resolveBuiltinDeviceTarget(targetTrack, parameterId);
    if (!target) {
        return null;
    }

    const { device, paramId } = target;
    const hasOwnValue = Object.hasOwn(device.parameterValues, paramId);
    const existingValue = device.parameterValues[paramId];
    if (hasOwnValue && existingValue !== undefined && Number.isFinite(existingValue)) {
        return null;
    }

    const value = resolveMissingBuiltinDefaultValue(device, paramId);
    if (value === null) {
        return null;
    }

    return {
        type: 'setDeviceParameter',
        payload: {
            deviceId: device.id,
            paramId,
            value,
            expectedTrackId: trackId,
            expectedDeviceType: device.type,
            expectedDeviceIds: targetTrack.devices.map((candidate) => candidate.id),
            expectedValuePresent: hasOwnValue,
            expectedTrackFrozen: targetTrack.frozen,
            automationRecordingPolicy: 'suppressed',
        },
    };
}

/**
 * Adds a track automation lane, atomically seeding a missing built-in base
 * value in the same undo group when the target device omits the key.
 */
export function addAutomationLaneWithBaseValue(trackId: string, parameterId: string, parameterName: string): void {
    const baseAction = buildMissingBuiltinBaseValueAction({ trackId, parameterId });
    if (!baseAction) {
        addAutomationLane(trackId, parameterId, parameterName);
        return;
    }

    void executeUserAppActionBatch(
        [
            baseAction,
            {
                type: 'addAutomationLane',
                payload: { trackId, parameterId, parameterName },
            },
        ],
        { groupLabel: `Add ${parameterName} automation lane` }
    );
}
