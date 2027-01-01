import { trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    derivedDeviceParameterValue,
    getAutomationDeviceDescriptor,
    keptLinkedDeviceParameterValues,
} from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getSendAutomationBusId } from '#/modules/Automation/useCases';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import {
    createDeviceAutomationTargetId,
    getDeviceAutomationParameterId,
    resolveDeviceAutomationTargetIndex,
} from '#/utils/automationDeviceTarget';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { findEquivalentAutomationLane } from './automationViewHelpers';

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

/** What plays for an unsaved parameter: what a saved one sets it to, else its declared default. */
function resolveMissingBuiltinValue(device: Track['devices'][number], paramId: string): number | null {
    const parameter = getAutomationDeviceDescriptor(device.type)?.parameters.find(
        (candidate) => candidate.id === paramId && candidate.automatable
    );
    if (!parameter || !Number.isFinite(parameter.defaultValue)) {
        return null;
    }
    const value = derivedDeviceParameterValue(device.type, paramId, device.parameterValues) ?? parameter.defaultValue;
    return clampDeviceParameterValue({ deviceType: device.type, paramId, value });
}

/**
 * Returns a suppressed `setDeviceParameter` action seeding what plays for a
 * built-in device when an automation target omits its own key in
 * `device.parameterValues`, keeping what plays for the values that parameter
 * sets along. Returns `null` for non-device targets, external
 * plugins, ambiguous targets, parameters that already have an own key
 * (including non-finite values or `undefined`), or parameters without a finite
 * default value.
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
    if (Object.hasOwn(device.parameterValues, paramId)) {
        return null;
    }

    const value = resolveMissingBuiltinValue(device, paramId);
    if (value === null) {
        return null;
    }
    const linkedValues = keptLinkedDeviceParameterValues(device, paramId);

    const payload: Extract<AppAction, { type: 'setDeviceParameter' }>['payload'] = {
        deviceId: device.id,
        paramId,
        value,
        expectedTrackId: trackId,
        expectedDeviceType: device.type,
        expectedDeviceIds: targetTrack.devices.map((candidate) => candidate.id),
        expectedValuePresent: false,
        expectedTrackFrozen: targetTrack.frozen,
        automationRecordingPolicy: 'suppressed',
    };
    if (linkedValues !== undefined) {
        payload.linkedValues = linkedValues;
    }

    return { type: 'setDeviceParameter', payload };
}

function hasExistingTrackLane(trackId: string, parameterId: string, excludeLaneId?: string): boolean {
    const trackLanes = (automationStore.value?.lanes ?? []).filter(
        (lane) => lane.trackId === trackId && !lane.clipId && (excludeLaneId === undefined || lane.id !== excludeLaneId)
    );
    if (trackLanes.length === 0) {
        return false;
    }
    if (trackLanes.some((lane) => lane.parameterId === parameterId)) {
        return true;
    }
    if (parameterId === 'gain' || parameterId === 'pan' || getSendAutomationBusId(parameterId) !== null) {
        return false;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        return false;
    }
    return findEquivalentAutomationLane(parameterId, trackLanes, track.devices, trackId) !== undefined;
}

/**
 * Adds a track automation lane as one recorded undo step, atomically seeding a
 * missing built-in base value in the same undo group when the target device
 * omits the own key.
 */
export function addAutomationLaneWithBaseValue(trackId: string, parameterId: string, parameterName: string): void {
    if (hasExistingTrackLane(trackId, parameterId)) {
        return;
    }

    const baseAction = buildMissingBuiltinBaseValueAction({ trackId, parameterId });
    const laneId = `auto-${crypto.randomUUID()}`;
    const canAdd = () => !hasExistingTrackLane(trackId, parameterId, laneId);
    const addLaneAction = {
        type: 'addAutomationLane' as const,
        payload: { trackId, parameterId, parameterName, laneId },
    };

    if (baseAction) {
        void executeUserAppActionBatch([baseAction, addLaneAction], {
            shouldExecute: canAdd,
            groupLabel: `Add ${parameterName} automation lane`,
        }).catch((error: unknown) => {
            notifyUser(error instanceof Error ? error.message : 'Failed to add automation lane', 'error');
        });
        return;
    }

    void executeUserAppAction(addLaneAction, { shouldExecute: canAdd, shouldCommit: canAdd }).catch(
        (error: unknown) => {
            notifyUser(error instanceof Error ? error.message : 'Failed to add automation lane', 'error');
        }
    );
}
