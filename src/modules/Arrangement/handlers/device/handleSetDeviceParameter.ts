import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { type AutomationRecordingPolicy } from '#/modules/Automation/events';
import { captureAutomationRecordingRollback } from '#/modules/Automation/useCases';
import { createHandler } from '#/utils/createHandler';
import { normalizeDeviceParameterValueUnit, type DeviceParameterValueUnit } from '#/utils/deviceParameterValueUnit';
import { type HandlerValidationContext } from '#/utils/handlerContract';
import { runAllEffects } from '#/utils/runEffects';

import { getPluginById, type DeviceParameter } from '../../models/DeviceParameter';
import { clampDeviceParameterValue, findDeviceParameterDefault } from '../../models/DeviceParameterLaw';
import { derivedDeviceParameterValue, linkedDeviceParameterValues } from '../../models/LinkedParametersByDeviceType';
import {
    isLinkedParameterReplayFor,
    type LinkedParameterReplay,
    pinsTypeOfLinkedValues,
    planLinkedParameterWrites,
} from '../../models/LinkedParameterWrites';
import { type Device } from '../../models/Track';
import { getPlannedDevicePatchState } from '../../useCases/device/getPlannedDevicePatchState';
import { setDeviceParameter } from '../../useCases/device/setDeviceParameter/setDeviceParameter';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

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
    context: HandlerValidationContext | undefined
): LinkedParameterReplay | undefined {
    if (linkedValues === undefined && context?.replaysRecordedHistory) {
        return {};
    }
    return linkedValues;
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

function normalizeRoundedNumber(value: number): number {
    return Object.is(value, -0) || value === 0 ? 0 : value;
}

function formatNumericParameterValue(value: number, unit: string, precision: 'default' | 'fine'): string {
    if (!Number.isFinite(value)) {
        return String(value);
    }
    const rounded = normalizeRoundedNumber(
        precision === 'default' ? Number(value.toFixed(3)) : Number(value.toPrecision(9))
    );
    const sign = (unit === 'dB' || unit === 'dBTP') && rounded > 0 ? '+' : '';
    return `${sign}${String(rounded)}`;
}

function resolveParameterLabelValue(value: number, parameter: DeviceParameter): string | null {
    if (parameter.type === 'choice' && Number.isInteger(value)) {
        const choice = parameter.choices?.[value];
        if (choice !== undefined && choice.trim() !== '') {
            return choice;
        }
    }
    if (parameter.type === 'bool' && (value === 0 || value === 1)) {
        return value === 0 ? 'Off' : 'On';
    }
    return null;
}

function formatTransitionPair(input: {
    previousText: string;
    committedText: string;
    previousIsNumeric: boolean;
    committedIsNumeric: boolean;
    unit: string;
}): string {
    const { previousText, committedText, previousIsNumeric, committedIsNumeric, unit } = input;
    if (unit === ':1') {
        const fromText = previousIsNumeric ? `${previousText}:1` : previousText;
        const toText = committedIsNumeric ? `${committedText}:1` : committedText;
        return `${fromText} → ${toText}`;
    }
    if (!unit) {
        return `${previousText} → ${committedText}`;
    }
    if (previousIsNumeric && committedIsNumeric) {
        return `${previousText} → ${committedText} ${unit}`;
    }
    const fromText = previousIsNumeric ? `${previousText} ${unit}` : previousText;
    const toText = committedIsNumeric ? `${committedText} ${unit}` : committedText;
    return `${fromText} → ${toText}`;
}

function formatParameterTransition(previousValue: number, committedValue: number, parameter: DeviceParameter): string {
    const { unit } = parameter;
    const previousLabel = resolveParameterLabelValue(previousValue, parameter);
    const committedLabel = resolveParameterLabelValue(committedValue, parameter);
    const previousIsNumeric = previousLabel === null;
    const committedIsNumeric = committedLabel === null;

    if (!previousIsNumeric && !committedIsNumeric) {
        return `${previousLabel} → ${committedLabel}`;
    }

    let previousText = previousLabel ?? formatNumericParameterValue(previousValue, unit, 'default');
    let committedText = committedLabel ?? formatNumericParameterValue(committedValue, unit, 'default');

    if (previousIsNumeric && committedIsNumeric && previousValue !== committedValue && previousText === committedText) {
        previousText = formatNumericParameterValue(previousValue, unit, 'fine');
        committedText = formatNumericParameterValue(committedValue, unit, 'fine');
    }

    return formatTransitionPair({ previousText, committedText, previousIsNumeric, committedIsNumeric, unit });
}

function formatParameterTarget(input: {
    ownerName: string | undefined;
    deviceName: string | undefined;
    deviceType: string;
    parameterName: string;
}): string {
    const trackName = input.ownerName?.trim();
    const deviceName = input.deviceName?.trim() || input.deviceType;
    const target = `${deviceName} ${input.parameterName}`;
    return trackName ? `${trackName} · ${target}` : target;
}

function resolveOutcomeTarget(input: { deviceId: string; paramId: string }) {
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
    return { owner, device, previousValue, parameter };
}

function describeParameterOutcome(input: { deviceId: string; paramId: string; value: number }): string | null {
    const resolved = resolveOutcomeTarget(input);
    if (!resolved) {
        return null;
    }
    const { owner, device, previousValue, parameter } = resolved;
    const committedValue = clampDeviceParameterValue({
        deviceType: device.type,
        paramId: input.paramId,
        value: input.value,
    });
    const target = formatParameterTarget({
        ownerName: owner.name,
        deviceName: device.name,
        deviceType: device.type,
        parameterName: parameter.name,
    });
    const transition = formatParameterTransition(previousValue, committedValue, parameter);
    return `${target} ${transition}`;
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
    value: number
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
    automationRecordingPolicy?: AutomationRecordingPolicy;
    valueUnit?: DeviceParameterValueUnit;
};

function buildParameterReplayActions(payload: DescribePayload, snapshot: DescribeSnapshot) {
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
        const restoreWrites = engineRestoreWrites(device, action.payload.paramId, action.payload.value);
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
