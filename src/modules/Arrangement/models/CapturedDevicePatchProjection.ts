import { type DevicePatchTransitionMetadata, resolveDevicePatchTransition } from '#/utils/resolveDevicePatchTransition';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { clampDeviceParameterValue } from './DeviceParameterLaw';
import { type DevicePatchState, type DevicePatchStateFieldScope } from './DevicePatchState';
import { type Device, type DeviceStateChunk } from './Track';

function matchesCapturedDeviceState(device: Device, expectedChunk: DevicePatchState['deviceState']): boolean {
    if (expectedChunk === null) {
        return !Object.hasOwn(device, 'deviceState');
    }
    return Object.hasOwn(device, 'deviceState') && valuesEqual(device.deviceState, expectedChunk);
}

function matchesCapturedParameter(parameters: Device['parameterValues'], key: string, previous: unknown): boolean {
    if (previous === null) {
        return !Object.hasOwn(parameters, key);
    }
    return (
        typeof previous === 'number' &&
        Number.isFinite(previous) &&
        Object.hasOwn(parameters, key) &&
        parameters[key] === previous
    );
}

/** The owned `deviceState.data` fields of a chunk, with undefined treated as absent. */
export function readCapturedDeviceStateFields(
    deviceState: unknown,
    dataKeys: DevicePatchStateFieldScope
): Record<string, unknown> {
    if (!isRecord(deviceState) || !isRecord(deviceState.data)) {
        return {};
    }
    const fields: Record<string, unknown> = {};
    for (const key of dataKeys) {
        const value = deviceState.data[key];
        if (value !== undefined) {
            fields[key] = value;
        }
    }
    return fields;
}

export function matchesCapturedDeviceStateFields(
    current: unknown,
    expected: unknown,
    dataKeys: DevicePatchStateFieldScope
): boolean {
    return valuesEqual(
        readCapturedDeviceStateFields(current, dataKeys),
        readCapturedDeviceStateFields(expected, dataKeys)
    );
}

function writeCapturedDeviceStateFields(
    current: DeviceStateChunk | null,
    next: DeviceStateChunk | null,
    dataKeys: DevicePatchStateFieldScope
): DeviceStateChunk | null {
    const nextFields: DeviceStateChunk['data'] = {};
    if (next !== null) {
        for (const key of dataKeys) {
            const value = next.data[key];
            if (value !== undefined) {
                nextFields[key] = value;
            }
        }
    }
    if (current === null) {
        if (next === null || Object.keys(nextFields).length === 0) {
            return null;
        }
        return { version: next.version, data: nextFields };
    }
    const siblings = Object.fromEntries(Object.entries(current.data).filter(([key]) => !dataKeys.includes(key)));
    if (Object.keys(nextFields).length === 0) {
        if (Object.keys(siblings).length === 0) {
            return null;
        }
        return { version: current.version, data: siblings };
    }
    return { version: next?.version ?? current.version, data: { ...siblings, ...nextFields } };
}

function matchesCapturedDeviceStateForPatch(
    device: Device,
    expectedChunk: DevicePatchState['deviceState'],
    deviceStateDataKeys?: DevicePatchStateFieldScope
): boolean {
    if (deviceStateDataKeys === undefined) {
        return matchesCapturedDeviceState(device, expectedChunk);
    }
    if (Object.hasOwn(device, 'deviceState') && device.deviceState === undefined) {
        return false;
    }
    return matchesCapturedDeviceStateFields(device.deviceState ?? null, expectedChunk, deviceStateDataKeys);
}

function resolveNextDeviceState(
    device: Device,
    expectedChunk: DevicePatchState['deviceState'],
    nextChunk: DevicePatchState['deviceState'],
    deviceStateDataKeys?: DevicePatchStateFieldScope
): { chunk: DeviceStateChunk | null } | null {
    if (!matchesCapturedDeviceStateForPatch(device, expectedChunk, deviceStateDataKeys)) {
        return null;
    }
    if (deviceStateDataKeys !== undefined) {
        const chunk = writeCapturedDeviceStateFields(device.deviceState ?? null, nextChunk, deviceStateDataKeys);
        if (chunk === null) {
            return { chunk: null };
        }
        return { chunk: structuredClone(chunk) };
    }
    if (nextChunk === null) {
        return { chunk: null };
    }
    return { chunk: structuredClone(nextChunk) };
}

function projectCapturedParameterValues(
    device: Device,
    expected: DevicePatchState,
    next: DevicePatchState,
    mode: 'authored' | 'restore-captured'
): Record<string, number> | null {
    const keys = Object.keys(expected.parameterValues);
    const nextKeys = Object.keys(next.parameterValues);
    if (keys.length !== nextKeys.length || keys.some((key) => !Object.hasOwn(next.parameterValues, key))) {
        return null;
    }
    const parameterValues = structuredClone(device.parameterValues);
    for (const key of keys) {
        if (!matchesCapturedParameter(device.parameterValues, key, expected.parameterValues[key])) {
            return null;
        }
        const value = next.parameterValues[key];
        if (value === null) {
            delete parameterValues[key];
            continue;
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            return null;
        }
        if (mode === 'restore-captured') {
            parameterValues[key] = value;
            continue;
        }
        parameterValues[key] = clampDeviceParameterValue({ deviceType: device.type, paramId: key, value });
    }
    return parameterValues;
}

type CapturedDevicePatchProjectionOptions = {
    mode?: 'authored' | 'restore-captured';
    deviceStateDataKeys?: DevicePatchStateFieldScope;
};

function projectCapturedDevicePatchWithOptions(
    device: Device,
    expected: DevicePatchState,
    next: DevicePatchState,
    options: CapturedDevicePatchProjectionOptions
): Device | null {
    const resolvedState = resolveNextDeviceState(
        device,
        expected.deviceState,
        next.deviceState,
        options.deviceStateDataKeys
    );
    if (resolvedState === null) {
        return null;
    }
    const parameterValues = projectCapturedParameterValues(device, expected, next, options.mode ?? 'authored');
    if (parameterValues === null) {
        return null;
    }
    const { deviceState: previousChunk, ...withoutChunk } = device;
    void previousChunk;
    const nextDevice = { ...withoutChunk, parameterValues };
    if (resolvedState.chunk === null) {
        return nextDevice;
    }
    return { ...nextDevice, deviceState: resolvedState.chunk };
}

/** Compile one guarded footprint before its owner publishes any field. */
export function projectCapturedDevicePatch(
    device: Device,
    expected: DevicePatchState,
    next: DevicePatchState,
    mode: 'authored' | 'restore-captured' = 'authored'
): Device | null {
    return projectCapturedDevicePatchWithOptions(device, expected, next, { mode });
}

type CapturedDevicePatchScopedOptions = {
    deviceStateDataKeys: DevicePatchStateFieldScope;
    mode?: 'authored' | 'restore-captured';
};

/** Compile a field-scoped footprint that carries the device's sibling `deviceState` fields. */
export function projectCapturedDevicePatchScoped(
    device: Device,
    expected: DevicePatchState,
    next: DevicePatchState,
    { deviceStateDataKeys, mode }: CapturedDevicePatchScopedOptions
): Device | null {
    return projectCapturedDevicePatchWithOptions(device, expected, next, { deviceStateDataKeys, mode });
}

/** Compile an exact write from the projected device's captured leaves. */
export function projectCapturedDevicePatchWithMetadata(
    device: Device,
    expected: DevicePatchState,
    next: DevicePatchState,
    metadata: DevicePatchTransitionMetadata<DeviceStateChunk>
): Device | null {
    if (Object.hasOwn(device, 'deviceState') && device.deviceState === undefined) {
        return null;
    }
    const parameterValues: DevicePatchState['parameterValues'] = {};
    for (const key of Object.keys(expected.parameterValues)) {
        if (!Object.hasOwn(device.parameterValues, key)) {
            parameterValues[key] = null;
            continue;
        }
        const value = device.parameterValues[key];
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            return null;
        }
        parameterValues[key] = value;
    }
    const transition = resolveDevicePatchTransition(
        { deviceState: device.deviceState ?? null, parameterValues },
        expected,
        next,
        metadata
    );
    return transition ? projectCapturedDevicePatch(device, transition.expected, transition.next) : null;
}
