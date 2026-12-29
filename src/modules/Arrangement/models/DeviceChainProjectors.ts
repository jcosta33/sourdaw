import { type AppAction } from '#/utils/handlerContract';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';
import { valuesEqual } from '#/utils/structuralEquality';

import { composeAddedDeviceParameterValues, resolveAddedDeviceInternalParameters } from './AddedDeviceParameterValues';
import {
    projectCapturedDevicePatch,
    projectCapturedDevicePatchScoped,
    projectCapturedDevicePatchWithMetadata,
} from './CapturedDevicePatchProjection';
import { clampDeviceParameterValue } from './DeviceParameterLaw';
import { type PluginDescriptor } from './DeviceParameterTypes';
import { type DevicePatchState, type DevicePatchStateFieldScope } from './DevicePatchState';
import { applyLinkedParameterWrites, planLinkedParameterWrites } from './LinkedParameterWrites';
import { type Device } from './Track';

type AddDeviceAction = Extract<AppAction, { type: 'addDevice' }>;

function createProjectedDevice(
    deviceId: string,
    { deviceType, initialDeviceState, initialBacteriaLinearCrossoverRevision }: AddDeviceAction['payload'],
    plugins: readonly PluginDescriptor[]
): Device {
    const plugin = plugins.find(
        (candidate) => candidate.id === deviceType || candidate.name.toLowerCase() === deviceType.toLowerCase()
    );
    const parameterValues = composeAddedDeviceParameterValues(
        plugin,
        resolveAddedDeviceInternalParameters(plugin, initialBacteriaLinearCrossoverRevision)
    );
    const device: Device = {
        id: deviceId,
        name: plugin?.name ?? deviceType,
        type: plugin?.id ?? deviceType,
        bypassed: false,
        parameterValues,
    };
    if (initialDeviceState !== undefined) {
        device.deviceState = structuredClone(initialDeviceState);
    }
    return device;
}

export function projectAddedDevice(
    chain: Device[],
    action: AddDeviceAction,
    plugins: readonly PluginDescriptor[]
): Device[] {
    const { deviceId, afterDeviceId } = action.payload;
    if (!deviceId) {
        return chain;
    }
    const device = createProjectedDevice(deviceId, action.payload, plugins);
    let anchor = chain.length - 1;
    if (afterDeviceId) {
        anchor = chain.findIndex((candidate) => candidate.id === afterDeviceId);
    }
    chain.splice(anchor + 1, 0, device);
    return chain;
}

export function projectReorderedDevice(
    chain: Device[],
    action: Extract<AppAction, { type: 'reorderDevices' }>
): Device[] {
    const index = chain.findIndex((device) => device.id === action.payload.deviceId);
    if (index >= 0 && action.payload.targetIndex >= 0 && action.payload.targetIndex < chain.length) {
        const [device] = chain.splice(index, 1);
        if (device) {
            chain.splice(action.payload.targetIndex, 0, device);
        }
    }
    return chain;
}

export function projectFermenterPatch(
    devices: Device[],
    action: Extract<AppAction, { type: 'setFermenterPatch' }>
): Device[] {
    const index = devices.findIndex((device) => device.id === action.payload.deviceId);
    const current = devices[index];
    const next =
        current && projectCapturedDevicePatch(current, action.payload.expectedProject, action.payload.afterProject);
    if (next) {
        devices[index] = next;
    }
    return devices;
}

export function projectLevainIdentity(
    devices: Device[],
    action: Extract<AppAction, { type: 'setLevainIdentity' }>
): Device[] | null {
    const { deviceId, deviceIds, before, after, missingDeviceState } = action.payload;
    const index = devices.findIndex((device) => device.id === deviceId);
    const current = devices[index];
    if (
        current?.type !== DEVICE_TYPE_IDS.levain ||
        !valuesEqual(
            devices.map((device) => device.id),
            deviceIds
        )
    ) {
        return null;
    }
    const next = projectCapturedDevicePatchWithMetadata(current, before, after, {
        field: 'disclosureTier',
        allowedValues: ['basic', 'expert'],
        missingChunk: missingDeviceState,
    });
    if (!next) {
        return null;
    }
    devices[index] = next;
    return devices;
}

type FactoryPatchProjection = {
    deviceId: string;
    deviceIds: readonly string[];
    deviceType: string;
    before: DevicePatchState;
    after: DevicePatchState;
    deviceStateDataKeys?: DevicePatchStateFieldScope;
};

export function projectFactoryPatch(
    devices: Device[],
    { deviceId, deviceIds, deviceType, before, after, deviceStateDataKeys }: FactoryPatchProjection
): Device[] | null {
    const index = devices.findIndex((device) => device.id === deviceId);
    const current = devices[index];
    if (
        current?.type !== deviceType ||
        !valuesEqual(
            devices.map((device) => device.id),
            deviceIds
        )
    ) {
        return null;
    }
    let next: Device | null;
    if (deviceStateDataKeys === undefined) {
        next = projectCapturedDevicePatch(current, before, after);
    } else {
        next = projectCapturedDevicePatchScoped(current, before, after, { deviceStateDataKeys });
    }
    if (!next) {
        return null;
    }
    devices[index] = next;
    return devices;
}

export function projectToasterFactoryKit(
    devices: Device[],
    action: Extract<AppAction, { type: 'setToasterFactoryKit' }>
): Device[] | null {
    const { deviceId, deviceIds, before, after } = action.payload;
    return projectFactoryPatch(devices, {
        deviceId,
        deviceIds,
        deviceType: DEVICE_TYPE_IDS.toaster,
        before: { deviceState: before, parameterValues: {} },
        after: { deviceState: after, parameterValues: {} },
    });
}

export function projectDeviceWrite(
    device: Device | undefined,
    action: Extract<AppAction, { type: 'setDeviceParameter' | 'setDeviceState' }>
): void {
    if (!device) {
        return;
    }
    if (action.type === 'setDeviceState') {
        device.deviceState = structuredClone(action.payload.state);
        return;
    }
    const { paramId, value, deleteParameter, linkedValues, skipLinkedParameters } = action.payload;
    const clamped = clampDeviceParameterValue({ deviceType: device.type, paramId, value });
    const linked = planLinkedParameterWrites({
        device,
        paramId,
        value: clamped,
        deleteParameter,
        replay: linkedValues,
        skipLinkedParameters,
    });
    if (deleteParameter) {
        delete device.parameterValues[paramId];
    } else {
        device.parameterValues[paramId] = clamped;
    }
    applyLinkedParameterWrites(device.parameterValues, linked);
}
