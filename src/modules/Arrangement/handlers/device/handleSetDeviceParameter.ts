import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { type AutomationRecordingPolicy } from '#/modules/Automation/events';
import { captureAutomationRecordingRollback } from '#/modules/Automation/useCases';
import { createHandler } from '#/utils/createHandler';
import { normalizeDeviceParameterValueUnit, type DeviceParameterValueUnit } from '#/utils/deviceParameterValueUnit';
import { type HandlerValidationContext } from '#/utils/handlerContract';
import { derivedDeviceParameterValue, linkedDeviceParameterValues } from '#/utils/linkedDeviceParameters';
import { runAllEffects } from '#/utils/runEffects';

import { getPluginById } from '../../models/DeviceParameter';
import { clampDeviceParameterValue, findDeviceParameterDefault } from '../../models/DeviceParameterLaw';
import {
    isLinkedParameterReplayFor,
    type LinkedParameterPlan,
    type LinkedParameterReplay,
    planLinkedParameterWrites,
} from '../../models/LinkedParameterWrites';
import { type Device } from '../../models/Track';
import { getPlannedDevicePatchState } from '../../useCases/device/getPlannedDevicePatchState';
import { setDeviceParameter } from '../../useCases/device/setDeviceParameter/setDeviceParameter';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { validateSetDeviceParameterSessionEntry } from './validateSetDeviceParameterSessionEntry';

function hasExecutionGuards(action: {
    payload: {
        expectedTrackId?: string;
        expectedDeviceType?: string;
        expectedDeviceIds?: readonly string[];
        expectedValue?: number;
        expectedValuePresent?: boolean;
        expectedTrackFrozen?: boolean;
        linkedValues?: LinkedParameterReplay;
    };
}): boolean {
    return (
        action.payload.linkedValues !== undefined ||
        action.payload.expectedTrackId !== undefined ||
        action.payload.expectedDeviceType !== undefined ||
        action.payload.expectedDeviceIds !== undefined ||
        action.payload.expectedValue !== undefined ||
        action.payload.expectedValuePresent !== undefined ||
        action.payload.expectedTrackFrozen !== undefined
    );
}

function resolveDeviceTarget(
    action: { payload: { deviceId: string; paramId?: string; expectedTrackId?: string } },
    context?: HandlerValidationContext
) {
    if (context) {
        const { paramId } = action.payload;
        const parameterIds = paramId ? [paramId] : [];
        if (paramId === 'masterGain') {
            parameterIds.push('master_gain');
        }
        const readPlanned = (ids: readonly string[]) =>
            getPlannedDevicePatchState({
                deviceId: action.payload.deviceId,
                trackId: action.payload.expectedTrackId,
                parameterIds: ids,
                context,
            });
        let planned = readPlanned(parameterIds);
        // A planned device's type is known only from the plan, and its type says what else to read.
        const linkedIds = Object.keys(linkedDeviceParameterValues(planned?.deviceType ?? '', paramId ?? '', 0));
        if (linkedIds.length > 0) {
            planned = readPlanned([...parameterIds, ...linkedIds]);
        }
        if (!planned) {
            return { owner: undefined, device: undefined };
        }
        const parameterValues: Record<string, number> = {};
        for (const [key, value] of Object.entries(planned.state.parameterValues)) {
            if (value !== null) {
                parameterValues[key] = value;
            }
        }
        return {
            owner: { id: planned.trackId, frozen: planned.frozen, devices: planned.deviceIds.map((id) => ({ id })) },
            device: { id: planned.deviceId, type: planned.deviceType, parameterValues },
        };
    }
    const owners = (getTrackStoreState()?.tracks ?? []).filter((track) =>
        track.devices.some((device) => device.id === action.payload.deviceId)
    );
    const owner = owners.length === 1 ? owners[0] : undefined;
    return { owner, device: owner?.devices.find((device) => device.id === action.payload.deviceId) };
}

function valueWhenParameterIsAbsent(
    device: Pick<Device, 'type' | 'parameterValues'>,
    paramId: string
): number | undefined {
    const legacyMaster =
        device.type === 'levain' && paramId === 'masterGain' ? device.parameterValues.master_gain : undefined;
    if (legacyMaster !== undefined && Number.isFinite(legacyMaster)) {
        return clampDeviceParameterValue({ deviceType: device.type, paramId, value: legacyMaster });
    }
    return findDeviceParameterDefault({ deviceType: device.type, paramId });
}

function nativeUnitMatches(
    action: {
        payload: {
            deviceId: string;
            paramId: string;
            value: number;
            valueUnit?: DeviceParameterValueUnit;
        };
    },
    context?: HandlerValidationContext
): boolean {
    if (action.payload.valueUnit === undefined) {
        return true;
    }
    const { device } = resolveDeviceTarget(action, context);
    const parameter = device
        ? getPluginById(device.type)?.parameters.find((candidate) => candidate.id === action.payload.paramId)
        : undefined;
    return (
        parameter !== undefined &&
        normalizeDeviceParameterValueUnit(parameter.unit) === action.payload.valueUnit &&
        Number.isFinite(action.payload.value) &&
        action.payload.value >= parameter.minValue &&
        action.payload.value <= parameter.maxValue
    );
}

function executionGuardsMatch(
    action: {
        payload: {
            deviceId: string;
            paramId: string;
            expectedTrackId?: string;
            expectedDeviceType?: string;
            expectedDeviceIds?: readonly string[];
            expectedValue?: number;
            expectedValuePresent?: boolean;
            expectedTrackFrozen?: boolean;
            linkedValues?: LinkedParameterReplay;
        };
    },
    context?: HandlerValidationContext
): boolean {
    if (!hasExecutionGuards(action)) {
        return true;
    }
    const { owner, device } = resolveDeviceTarget(action, context);
    const currentDeviceIds = owner?.devices.map((candidate) => candidate.id);
    const valuePresent = device ? Object.hasOwn(device.parameterValues, action.payload.paramId) : false;
    return (
        owner !== undefined &&
        device !== undefined &&
        (action.payload.expectedTrackId === undefined || owner.id === action.payload.expectedTrackId) &&
        (action.payload.expectedDeviceType === undefined || device.type === action.payload.expectedDeviceType) &&
        (action.payload.expectedDeviceIds === undefined ||
            (action.payload.expectedDeviceIds.length === currentDeviceIds?.length &&
                action.payload.expectedDeviceIds.every((deviceId, index) => currentDeviceIds[index] === deviceId))) &&
        (action.payload.expectedValuePresent === undefined || action.payload.expectedValuePresent === valuePresent) &&
        (action.payload.expectedValue === undefined ||
            (valuePresent && device.parameterValues[action.payload.paramId] === action.payload.expectedValue)) &&
        (action.payload.expectedTrackFrozen === undefined || owner.frozen === action.payload.expectedTrackFrozen) &&
        isLinkedParameterReplayFor(device.type, action.payload.paramId, action.payload.linkedValues ?? {}) &&
        Object.entries(action.payload.linkedValues ?? {}).every(
            ([linkedId, entry]) => (device.parameterValues[linkedId] ?? null) === entry.expectedValue
        )
    );
}

function runtimeAuthorityForParameter(
    action: { payload: { deviceId: string; paramId: string } },
    context?: HandlerValidationContext
) {
    const authority = context?.deviceParameterRuntimeAuthority;
    const owner = resolveDeviceTarget(action).owner;
    return authority?.trackId === owner?.id &&
        authority?.deviceId === action.payload.deviceId &&
        authority.paramId === action.payload.paramId
        ? authority
        : undefined;
}

function valueForParameterWrite(action: {
    payload: { deviceId: string; paramId: string; value: number; deleteParameter?: boolean };
}): number {
    const { paramId, value, deleteParameter } = action.payload;
    if (!deleteParameter || paramId !== 'masterGain' || !Number.isFinite(value)) {
        return value;
    }
    const { device } = resolveDeviceTarget(action);
    if (device?.type !== 'levain') {
        return value;
    }
    // Deleting the canonical key exposes the alias the live device still holds.
    return valueWhenParameterIsAbsent(device, paramId) ?? value;
}

/**
 * A replay of history that carries no values set along was recorded before they
 * were saved, so it leaves the saved ones alone.
 */
function recordedLinkedValues(
    linkedValues: LinkedParameterReplay | undefined,
    context: HandlerValidationContext | undefined
): LinkedParameterReplay | undefined {
    return linkedValues ?? (context?.replaysRecordedHistory ? {} : undefined);
}

function handleGuardedSetDeviceParameter(
    action: {
        payload: {
            deviceId: string;
            paramId: string;
            value: number;
            valueUnit?: DeviceParameterValueUnit;
            deleteParameter?: boolean;
            linkedValues?: LinkedParameterReplay;
            automationRecordingPolicy?: AutomationRecordingPolicy;
        };
    },
    context?: HandlerValidationContext
) {
    if (!executionGuardsMatch(action) || !nativeUnitMatches(action)) {
        return { status: 'conflict' as const };
    }
    const runtimeAuthority = runtimeAuthorityForParameter(action, context);
    const didWrite = setDeviceParameter(
        action.payload.deviceId,
        action.payload.paramId,
        valueForParameterWrite(action),
        {
            ...(action.payload.deleteParameter ? { deleteParameter: true } : {}),
            linkedValues: recordedLinkedValues(action.payload.linkedValues, context),
            ...(context?.executionMode === 'isolated-preview' || (runtimeAuthority && !runtimeAuthority.isCurrent())
                ? { projectOnly: true }
                : {}),
            ...(runtimeAuthority ? { runtimeOwner: runtimeAuthority.owner } : {}),
            automationRecordingPolicy: action.payload.automationRecordingPolicy,
        }
    );
    return toHandlerExecutionResult(didWrite);
}

function formatParameterValue(value: number, unit: string): string {
    if (unit === ':1') {
        return `${String(value)}:1`;
    }
    if (unit) {
        return `${String(value)} ${unit}`;
    }
    return String(value);
}

function describeParameterOutcome(input: { deviceId: string; paramId: string; value: number }): string | null {
    const owners = (getTrackStoreState()?.tracks ?? []).filter((track) =>
        track.devices.some((device) => device.id === input.deviceId)
    );
    const owner = owners.length === 1 ? owners[0] : undefined;
    const device = owner?.devices.find((candidate) => candidate.id === input.deviceId);
    const previousValue = device?.parameterValues[input.paramId];
    if (!owner || !device || previousValue === undefined) {
        return null;
    }
    const parameter = getPluginById(device.type)?.parameters.find((candidate) => candidate.id === input.paramId);
    if (!parameter) {
        return null;
    }
    const committedValue = clampDeviceParameterValue({
        deviceType: device.type,
        paramId: input.paramId,
        value: input.value,
    });
    return `Set "${owner.name}" (${owner.id}) device "${device.name}" (${device.id}, ${device.type}) parameter "${parameter.name}" (${parameter.id}) from ${formatParameterValue(previousValue, parameter.unit)} to ${formatParameterValue(committedValue, parameter.unit)}`;
}

function createRuntimeParameterRollbackFailure(input: {
    deviceId: string;
    error: unknown;
    paramId: string;
    trackId: string;
}): Error {
    const detail = input.error instanceof Error ? input.error.message : String(input.error);
    return new Error(
        `Runtime parameter rollback failed for ${input.trackId}/${input.deviceId}/${input.paramId}; manual repair is required: ${detail}`,
        { cause: input.error }
    );
}

export const handleSetDeviceParameter = createHandler<'setDeviceParameter'>({
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedTrackId !== undefined &&
        action.payload.expectedDeviceType !== undefined &&
        action.payload.expectedDeviceIds !== undefined &&
        action.payload.expectedValuePresent !== undefined,
    validate: (action, context) => executionGuardsMatch(action, context) && nativeUnitMatches(action, context),
    prepareAbort: (action, context) => {
        const runtimeAuthority = runtimeAuthorityForParameter(action, context);
        // A suppressed edit cannot reach the recording maps, so snapshotting and
        // restoring them would only be able to discard a pass some other writer
        // legitimately owns. The runtime parameter rollback below is unaffected:
        // the engine write happens under either policy.
        const rollbackAutomationRecording =
            action.payload.automationRecordingPolicy === 'suppressed' ? null : captureAutomationRecordingRollback();
        const owner = getTrackStoreState()?.tracks.find((track) =>
            track.devices.some((device) => device.id === action.payload.deviceId)
        );
        const device = owner?.devices.find((candidate) => candidate.id === action.payload.deviceId);
        const previousValue = device?.parameterValues[action.payload.paramId];
        const absentValue = device
            ? (derivedDeviceParameterValue(device.type, action.payload.paramId, device.parameterValues) ??
              valueWhenParameterIsAbsent(device, action.payload.paramId))
            : undefined;
        // The saved values, which after an abort must win over what the engine derives again.
        const previousLinked = device
            ? planLinkedParameterWrites({
                  device,
                  paramId: action.payload.paramId,
                  value: previousValue ?? action.payload.value,
                  deleteParameter: previousValue === undefined,
                  replay: {},
              }).writes
            : [];
        return () => {
            const effects: Array<() => void> = rollbackAutomationRecording ? [rollbackAutomationRecording] : [];
            const runtimeRollbackValue = previousValue ?? absentValue;
            if (owner && runtimeRollbackValue !== undefined && (!runtimeAuthority || runtimeAuthority.isCurrent())) {
                effects.unshift(() => {
                    try {
                        const restored = { paramId: action.payload.paramId, engine: runtimeRollbackValue };
                        for (const write of [restored, ...previousLinked]) {
                            updateDeviceParam(owner.id, action.payload.deviceId, write.paramId, write.engine);
                        }
                    } catch (error) {
                        throw createRuntimeParameterRollbackFailure({
                            deviceId: action.payload.deviceId,
                            error,
                            paramId: action.payload.paramId,
                            trackId: owner.id,
                        });
                    }
                });
            }
            runAllEffects(effects);
        };
    },
    execute: handleGuardedSetDeviceParameter,
    validateSessionEntry: validateSetDeviceParameterSessionEntry,
    isNoop: (action) => {
        if (!executionGuardsMatch(action) || !nativeUnitMatches(action)) {
            return false;
        }
        const device = getTrackStoreState()
            ?.tracks.flatMap((track) => track.devices)
            .find((candidate) => candidate.id === action.payload.deviceId);
        if (action.payload.deleteParameter) {
            return device !== undefined && !Object.hasOwn(device.parameterValues, action.payload.paramId);
        }
        return device?.parameterValues[action.payload.paramId] === action.payload.value;
    },
    describe: (alpha, context) => {
        const { owner, device: prev } = resolveDeviceTarget(alpha, context);
        const previousValue = prev?.parameterValues[alpha.payload.paramId];
        const previousValuePresent = prev ? Object.hasOwn(prev.parameterValues, alpha.payload.paramId) : false;
        const defaultValue = prev ? valueWhenParameterIsAbsent(prev, alpha.payload.paramId) : undefined;
        const exactLabel = describeParameterOutcome(alpha.payload);
        const expectedPreviousValue = alpha.payload.expectedValue ?? previousValue ?? defaultValue;
        const expectedPreviousValuePresent =
            alpha.payload.expectedValuePresent ??
            (alpha.payload.expectedValue === undefined ? previousValuePresent : true);
        const expectedTrackId = alpha.payload.expectedTrackId ?? owner?.id;
        const expectedDeviceType = alpha.payload.expectedDeviceType ?? prev?.type;
        const expectedDeviceIds = alpha.payload.expectedDeviceIds ?? owner?.devices.map((device) => device.id);
        const expectedTrackFrozen = alpha.payload.expectedTrackFrozen ?? owner?.frozen;
        const committedValue = expectedDeviceType
            ? clampDeviceParameterValue({
                  deviceType: expectedDeviceType,
                  paramId: alpha.payload.paramId,
                  value: alpha.payload.value,
              })
            : undefined;
        const linked: LinkedParameterPlan | undefined =
            prev && committedValue !== undefined
                ? planLinkedParameterWrites({
                      device: prev,
                      paramId: alpha.payload.paramId,
                      value: committedValue,
                      deleteParameter: alpha.payload.deleteParameter,
                      replay: alpha.payload.linkedValues,
                  })
                : undefined;
        // Undo and redo restore these rather than deriving them from the parameter they replay.
        const replayLinked = linked?.changesProject
            ? linked.writes.map(({ paramId, saved }) => ({
                  paramId,
                  before: prev?.parameterValues[paramId] ?? null,
                  after: saved,
              }))
            : undefined;
        const inverseLinked = replayLinked && {
            linkedValues: Object.fromEntries(
                replayLinked.map(({ paramId, before, after }) => [paramId, { value: before, expectedValue: after }])
            ),
        };
        const redoLinked = replayLinked && {
            linkedValues: Object.fromEntries(
                replayLinked.map(({ paramId, before, after }) => [paramId, { value: after, expectedValue: before }])
            ),
        };
        // Both replay legs inherit the forward policy: undoing or redoing a
        // static edit is still not a knob gesture.
        const automationRecordingPolicy = alpha.payload.automationRecordingPolicy;
        const carriedPolicy = automationRecordingPolicy === undefined ? {} : { automationRecordingPolicy };
        const carriedValueUnit = alpha.payload.valueUnit === undefined ? {} : { valueUnit: alpha.payload.valueUnit };
        return {
            label: exactLabel ?? `Set ${alpha.payload.paramId}`,
            inverseAction:
                expectedTrackId &&
                expectedDeviceType &&
                expectedDeviceIds &&
                expectedPreviousValue !== undefined &&
                committedValue !== undefined
                    ? {
                          type: 'setDeviceParameter',
                          payload: {
                              deviceId: alpha.payload.deviceId,
                              paramId: alpha.payload.paramId,
                              value: expectedPreviousValue,
                              expectedTrackId,
                              expectedDeviceType,
                              expectedDeviceIds: [...expectedDeviceIds],
                              expectedValue: committedValue,
                              expectedValuePresent: true,
                              ...(expectedTrackFrozen === undefined ? {} : { expectedTrackFrozen }),
                              ...(expectedPreviousValuePresent ? {} : { deleteParameter: true }),
                              ...inverseLinked,
                              ...carriedPolicy,
                              ...carriedValueUnit,
                          },
                      }
                    : null,
            redoAction:
                expectedTrackId &&
                expectedDeviceType &&
                expectedDeviceIds &&
                expectedPreviousValue !== undefined &&
                committedValue !== undefined
                    ? {
                          type: 'setDeviceParameter',
                          payload: {
                              deviceId: alpha.payload.deviceId,
                              paramId: alpha.payload.paramId,
                              value: committedValue,
                              expectedTrackId,
                              expectedDeviceType,
                              expectedDeviceIds: [...expectedDeviceIds],
                              expectedValue: expectedPreviousValuePresent ? expectedPreviousValue : undefined,
                              expectedValuePresent: expectedPreviousValuePresent,
                              ...(expectedTrackFrozen === undefined ? {} : { expectedTrackFrozen }),
                              ...redoLinked,
                              ...carriedPolicy,
                              ...carriedValueUnit,
                          },
                      }
                    : undefined,
        };
    },
    previewExecution: 'isolated-project',
    undoable: true,
    requiresAbortCompensation: false,
});
