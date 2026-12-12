import { findWithheldDeviceType } from '#/infra/release/deviceReleaseAdmission';
import { valuesEqual } from '#/utils/structuralEquality';

import { type DeviceSnapshot } from '../../models/DeviceSnapshot';
import { type SoundPreset } from '../../models/SoundPreset';

import { canonicalPresetDeviceParameters } from './canonicalPresetDeviceParameters';
import { initialSidebarPresetDeviceState } from './initialSidebarPresetDeviceState';

function hasUniqueIds(values: readonly string[]): boolean {
    return new Set(values).size === values.length;
}

function hasBoundedId(value: string): boolean {
    return value.length > 0 && value.length <= 128;
}

/** Rechecks a command snapshot against the authoritative catalog without trusting caller values or ids. */
export function matchesMaterializedPresetDevices(
    preset: SoundPreset,
    devices: readonly DeviceSnapshot[],
    replaysCapturedDevices = false
): boolean {
    if (
        preset.devices.length !== devices.length ||
        findWithheldDeviceType(preset.devices) !== undefined ||
        !hasUniqueIds(devices.map((device) => device.id))
    ) {
        return false;
    }
    return preset.devices.every((presetDevice, index) => {
        const device = devices[index];
        const parameterValues = canonicalPresetDeviceParameters(presetDevice.type, presetDevice.parameterValues);
        if (!device || !parameterValues) {
            return false;
        }
        const initialState = initialSidebarPresetDeviceState(preset, presetDevice);
        if (initialState && !replaysCapturedDevices && !valuesEqual(device.deviceState, initialState)) {
            return false;
        }
        const parameterIds = Object.keys(parameterValues);
        return (
            hasBoundedId(device.id) &&
            device.name === presetDevice.name &&
            device.type === presetDevice.type &&
            device.bypassed === false &&
            Object.keys(device.parameterValues).length === parameterIds.length &&
            parameterIds.every((parameterId) => device.parameterValues[parameterId] === parameterValues[parameterId])
        );
    });
}
