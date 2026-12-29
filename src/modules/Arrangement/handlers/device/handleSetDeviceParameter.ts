import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { type AutomationRecordingPolicy } from '#/modules/Automation/events';
import { captureAutomationRecordingRollback } from '#/modules/Automation/useCases';
import { createHandler } from '#/utils/createHandler';
import { normalizeDeviceParameterValueUnit, type DeviceParameterValueUnit } from '#/utils/deviceParameterValueUnit';
import { type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllEffects } from '#/utils/runEffects';

import { getPluginById } from '../../models/DeviceParameter';
import { clampDeviceParameterValue } from '../../models/DeviceParameterLaw';
import { derivedDeviceParameterValue, linkedDeviceParameterValues } from '../../models/LinkedParametersByDeviceType';
import {
    hasContradictoryLinkedWritePolicy,
    isLinkedParameterReplayFor,
    type LinkedParameterReplay,
    pinsTypeOfLinkedValues,
    planLinkedParameterWrites,
} from '../../models/LinkedParameterWrites';
import { type Device } from '../../models/Track';
import { valueWhenParameterIsAbsent } from '../../models/ValueWhenParameterIsAbsent';
import { getPlannedDevicePatchState } from '../../useCases/device/getPlannedDevicePatchState';
import { setDeviceParameter } from '../../useCases/device/setDeviceParameter/setDeviceParameter';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { describeParameterOutcome } from './describeParameterOutcome';
import { planReplayLinkedValues } from './planReplayLinkedValues';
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

function withoutAbsentValues(values: Readonly<Record<string, number | null>>): Record<string, number> {
    const parameterValues: Record<string, number> = {};
    for (const [key, value] of Object.entries(values)) {
        if (value !== null) {
            parameterValues[key] = value;
        }
    }
    return parameterValues;
}

/** The device as the batch planned so far leaves it. */
function plannedDeviceTarget(
    action: { payload: { deviceId: string; paramId?: string; expectedTrackId?: string } },
    context: HandlerValidationContext
) {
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
    const parameterValues = withoutAbsentValues(planned.state.parameterValues);
    return {
        owner: { id: planned.trackId, frozen: planned.frozen, devices: planned.deviceIds.map((id) => ({ id })) },
        device: { id: planned.deviceId, type: planned.deviceType, parameterValues },
    };
}

function liveDeviceTarget(deviceId: string) {
    const owners = (getTrackStoreState()?.tracks ?? []).filter((track) =>
        track.devices.some((device) => device.id === deviceId)
    );
    const owner = owners.length === 1 ? owners[0] : undefined;
    return { owner, device: owner?.devices.find((device) => device.id === deviceId) };
}

function resolveDeviceTarget(
    action: { payload: { deviceId: string; paramId?: string; expectedTrackId?: string } },
    context?: HandlerValidationContext
) {
    if (context) {
        return plannedDeviceTarget(action, context);
    }
    return liveDeviceTarget(action.payload.deviceId);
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

type ExecutionGuardPayload = {
    deviceId: string;
    paramId: string;
    expectedTrackId?: string;
    expectedDeviceType?: string;
    expectedDeviceIds?: readonly string[];
    expectedValue?: number;
    expectedValuePresent?: boolean;
    expectedTrackFrozen?: boolean;
    linkedValues?: LinkedParameterReplay;
    skipLinkedParameters?: boolean;
};

type ResolvedDeviceTarget = ReturnType<typeof resolveDeviceTarget>;

/**
 * Whether the device is still the type the write was recorded against, and takes
 * the values the write sets along.
 */
function deviceTypeTakesWrite(
    deviceType: string,
    payload: { paramId: string; expectedDeviceType?: string; linkedValues?: LinkedParameterReplay }
): boolean {
    if (payload.expectedDeviceType !== undefined && deviceType !== payload.expectedDeviceType) {
        return false;
    }
    if (!pinsTypeOfLinkedValues(payload)) {
        return false;
    }
    return (
        payload.linkedValues === undefined ||
        isLinkedParameterReplayFor(deviceType, payload.paramId, payload.linkedValues)
    );
}

function deviceIdsMatch(
    expectedDeviceIds: readonly string[] | undefined,
    currentDeviceIds: readonly string[] | undefined
): boolean {
    if (expectedDeviceIds === undefined) {
        return true;
    }
    return (
        currentDeviceIds !== undefined &&
        expectedDeviceIds.length === currentDeviceIds.length &&
        expectedDeviceIds.every((deviceId, index) => currentDeviceIds[index] === deviceId)
    );
}

function targetIdentityGuardsMatch(
    payload: ExecutionGuardPayload,
    owner: NonNullable<ResolvedDeviceTarget['owner']>,
    device: NonNullable<ResolvedDeviceTarget['device']>
): boolean {
    const trackMatches = payload.expectedTrackId === undefined || owner.id === payload.expectedTrackId;
    const typeMatches = deviceTypeTakesWrite(device.type, payload);
    const frozenMatches = payload.expectedTrackFrozen === undefined || owner.frozen === payload.expectedTrackFrozen;
    const chainMatches = deviceIdsMatch(
        payload.expectedDeviceIds,
        owner.devices.map((candidate) => candidate.id)
    );
    return trackMatches && typeMatches && frozenMatches && chainMatches;
}

function parameterValueGuardsMatch(
    payload: ExecutionGuardPayload,
    device: NonNullable<ResolvedDeviceTarget['device']>
): boolean {
    const valuePresent = Object.hasOwn(device.parameterValues, payload.paramId);
    const presenceMatches = payload.expectedValuePresent === undefined || payload.expectedValuePresent === valuePresent;
    const valueMatches =
        payload.expectedValue === undefined ||
        (valuePresent && device.parameterValues[payload.paramId] === payload.expectedValue);
    return presenceMatches && valueMatches;
}

function executionGuardsMatch(action: { payload: ExecutionGuardPayload }, context?: HandlerValidationContext): boolean {
    if (!hasExecutionGuards(action)) {
        return true;
    }
    const { owner, device } = resolveDeviceTarget(action, context);
    if (!owner || !device) {
        return false;
    }
    return (
        targetIdentityGuardsMatch(action.payload, owner, device) && parameterValueGuardsMatch(action.payload, device)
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
    context: HandlerValidationContext | undefined,
    skipLinkedParameters: boolean
): LinkedParameterReplay | undefined {
    if (skipLinkedParameters) {
        return undefined;
    }
    if (linkedValues === undefined && context?.replaysRecordedHistory) {
        return {};
    }
    return linkedValues;
}

function skipLinkedReplayOption(payload: { skipLinkedParameters?: boolean }): { skipLinkedParameters?: boolean } {
    return payload.skipLinkedParameters === true ? { skipLinkedParameters: true } : {};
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
            skipLinkedParameters?: boolean;
            automationRecordingPolicy?: AutomationRecordingPolicy;
        };
    },
    context?: HandlerValidationContext
) {
    if (hasContradictoryLinkedWritePolicy(action.payload)) {
        return { status: 'conflict' as const };
    }
    if (!executionGuardsMatch(action) || !nativeUnitMatches(action)) {
        return { status: 'conflict' as const };
    }
    const skipLinkedParameters = action.payload.skipLinkedParameters === true;
    const skipLinkedOption = skipLinkedReplayOption(action.payload);
    const runtimeAuthority = runtimeAuthorityForParameter(action, context);
    const didWrite = setDeviceParameter(
        action.payload.deviceId,
        action.payload.paramId,
        valueForParameterWrite(action),
        {
            ...(action.payload.deleteParameter ? { deleteParameter: true } : {}),
            linkedValues: recordedLinkedValues(action.payload.linkedValues, context, skipLinkedParameters),
            ...skipLinkedOption,
            ...(context?.executionMode === 'isolated-preview' || (runtimeAuthority && !runtimeAuthority.isCurrent())
                ? { projectOnly: true }
                : {}),
            ...(runtimeAuthority ? { runtimeOwner: runtimeAuthority.owner } : {}),
            automationRecordingPolicy: action.payload.automationRecordingPolicy,
        }
    );
    return toGuardedHandlerExecutionResult(didWrite, { guarded: hasExecutionGuards(action) });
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

/**
 * What the engine must be given to sound as `device` does now, should the write
 * of `paramId` be aborted: nothing when no value is known to go back to.
 */
function engineRestoreWrites(
    device: Device | undefined,
    paramId: string,
    value: number,
    skipLinkedParameters: boolean
): readonly Readonly<{ paramId: string; engine: number }>[] {
    if (!device) {
        return [];
    }
    const previousValue = device.parameterValues[paramId];
    const restoredValue =
        previousValue ??
        derivedDeviceParameterValue(device.type, paramId, device.parameterValues) ??
        valueWhenParameterIsAbsent(device, paramId);
    if (restoredValue === undefined) {
        return [];
    }
    // The saved values, which after an abort must win over what the engine derives again.
    const savedLinked = planLinkedParameterWrites({
        device,
        paramId,
        value: previousValue ?? value,
        deleteParameter: previousValue === undefined,
        replay: {},
        skipLinkedParameters,
    }).writes;
    return [{ paramId, engine: restoredValue }, ...savedLinked];
}

type DescribePayload = ExecutionGuardPayload & {
    value: number;
    valueUnit?: DeviceParameterValueUnit;
    automationRecordingPolicy?: AutomationRecordingPolicy;
};

type DescribeSnapshot = {
    expectedTrackId: string | undefined;
    expectedDeviceType: string | undefined;
    expectedDeviceIds: readonly string[] | undefined;
    expectedTrackFrozen: boolean | undefined;
    expectedPreviousValue: number | undefined;
    expectedPreviousValuePresent: boolean;
    committedValue: number | undefined;
    replayLinked: ReturnType<typeof planReplayLinkedValues>;
};

function resolvePreviousParameterState(
    payload: DescribePayload,
    prev: ResolvedDeviceTarget['device']
): { expectedPreviousValue: number | undefined; expectedPreviousValuePresent: boolean } {
    if (payload.expectedValue !== undefined) {
        return {
            expectedPreviousValue: payload.expectedValue,
            expectedPreviousValuePresent: payload.expectedValuePresent ?? true,
        };
    }
    if (!prev) {
        return {
            expectedPreviousValue: undefined,
            expectedPreviousValuePresent: payload.expectedValuePresent ?? false,
        };
    }
    const previousValue = prev.parameterValues[payload.paramId];
    const previousValuePresent = Object.hasOwn(prev.parameterValues, payload.paramId);
    const defaultValue = valueWhenParameterIsAbsent(prev, payload.paramId);
    return {
        expectedPreviousValue: previousValue ?? defaultValue,
        expectedPreviousValuePresent: payload.expectedValuePresent ?? previousValuePresent,
    };
}

function resolveDescribeSnapshot(
    alpha: { payload: DescribePayload },
    context?: HandlerValidationContext
): DescribeSnapshot {
    const { payload } = alpha;
    const { owner, device: prev } = resolveDeviceTarget(alpha, context);
    const expectedDeviceType = payload.expectedDeviceType ?? prev?.type;
    let committedValue: number | undefined;
    if (expectedDeviceType) {
        committedValue = clampDeviceParameterValue({
            deviceType: expectedDeviceType,
            paramId: payload.paramId,
            value: payload.value,
        });
    }
    const { expectedPreviousValue, expectedPreviousValuePresent } = resolvePreviousParameterState(payload, prev);
    return {
        expectedTrackId: payload.expectedTrackId ?? owner?.id,
        expectedDeviceType,
        expectedDeviceIds: payload.expectedDeviceIds ?? owner?.devices.map((device) => device.id),
        expectedTrackFrozen: payload.expectedTrackFrozen ?? owner?.frozen,
        expectedPreviousValue,
        expectedPreviousValuePresent,
        committedValue,
        replayLinked: planReplayLinkedValues(prev, payload, committedValue),
    };
}

type ReplayActionPayload = {
    deviceId: string;
    paramId: string;
    value: number;
    expectedTrackId: string;
    expectedDeviceType: string;
    expectedDeviceIds: string[];
    expectedValue: number | undefined;
    expectedValuePresent: boolean;
    expectedTrackFrozen?: boolean;
    deleteParameter?: boolean;
    linkedValues?: LinkedParameterReplay;
    skipLinkedParameters?: boolean;
    automationRecordingPolicy?: AutomationRecordingPolicy;
    valueUnit?: DeviceParameterValueUnit;
};

function buildParameterReplayActions(payload: DescribePayload, snapshot: DescribeSnapshot) {
    const skipLinkedOption = skipLinkedReplayOption(payload);
    const {
        expectedTrackId,
        expectedDeviceType,
        expectedDeviceIds,
        expectedTrackFrozen,
        expectedPreviousValue,
        expectedPreviousValuePresent,
        committedValue,
        replayLinked,
    } = snapshot;
    if (
        !expectedTrackId ||
        !expectedDeviceType ||
        !expectedDeviceIds ||
        expectedPreviousValue === undefined ||
        committedValue === undefined
    ) {
        return { inverseAction: null, redoAction: undefined };
    }
    const inversePayload: ReplayActionPayload = {
        deviceId: payload.deviceId,
        paramId: payload.paramId,
        value: expectedPreviousValue,
        expectedTrackId,
        expectedDeviceType,
        expectedDeviceIds: [...expectedDeviceIds],
        expectedValue: committedValue,
        expectedValuePresent: true,
        ...skipLinkedOption,
    };
    const redoPayload: ReplayActionPayload = {
        deviceId: payload.deviceId,
        paramId: payload.paramId,
        value: committedValue,
        expectedTrackId,
        expectedDeviceType,
        expectedDeviceIds: [...expectedDeviceIds],
        expectedValue: expectedPreviousValuePresent ? expectedPreviousValue : undefined,
        expectedValuePresent: expectedPreviousValuePresent,
        ...skipLinkedOption,
    };
    if (expectedTrackFrozen !== undefined) {
        inversePayload.expectedTrackFrozen = expectedTrackFrozen;
        redoPayload.expectedTrackFrozen = expectedTrackFrozen;
    }
    if (!expectedPreviousValuePresent) {
        inversePayload.deleteParameter = true;
    }
    if (replayLinked) {
        inversePayload.linkedValues = replayLinked.inverse.linkedValues;
        redoPayload.linkedValues = replayLinked.redo.linkedValues;
    }
    // Both replay legs inherit the forward policy: undoing or redoing a
    // static edit is still not a knob gesture.
    if (payload.automationRecordingPolicy !== undefined) {
        inversePayload.automationRecordingPolicy = payload.automationRecordingPolicy;
        redoPayload.automationRecordingPolicy = payload.automationRecordingPolicy;
    }
    if (payload.valueUnit !== undefined) {
        inversePayload.valueUnit = payload.valueUnit;
        redoPayload.valueUnit = payload.valueUnit;
    }
    return {
        inverseAction: { type: 'setDeviceParameter' as const, payload: inversePayload },
        redoAction: { type: 'setDeviceParameter' as const, payload: redoPayload },
    };
}

function describeSetDeviceParameter(alpha: { payload: DescribePayload }, context?: HandlerValidationContext) {
    const exactLabel = describeParameterOutcome(alpha.payload);
    const snapshot = resolveDescribeSnapshot(alpha, context);
    const replayActions = buildParameterReplayActions(alpha.payload, snapshot);
    return {
        label: exactLabel ?? `Set ${alpha.payload.paramId}`,
        ...replayActions,
    };
}

export const handleSetDeviceParameter = createHandler<'setDeviceParameter'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedTrackId !== undefined &&
        action.payload.expectedDeviceType !== undefined &&
        action.payload.expectedDeviceIds !== undefined &&
        action.payload.expectedValuePresent !== undefined,
    validate: (action, context) =>
        !hasContradictoryLinkedWritePolicy(action.payload) &&
        executionGuardsMatch(action, context) &&
        nativeUnitMatches(action, context),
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
        const restoreWrites = engineRestoreWrites(
            device,
            action.payload.paramId,
            action.payload.value,
            action.payload.skipLinkedParameters === true
        );
        return () => {
            const effects: Array<() => void> = rollbackAutomationRecording ? [rollbackAutomationRecording] : [];
            if (owner && restoreWrites.length > 0 && (!runtimeAuthority || runtimeAuthority.isCurrent())) {
                effects.unshift(() => {
                    try {
                        for (const write of restoreWrites) {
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
    describe: describeSetDeviceParameter,
    previewExecution: 'isolated-project',
    undoable: true,
    requiresAbortCompensation: false,
});
