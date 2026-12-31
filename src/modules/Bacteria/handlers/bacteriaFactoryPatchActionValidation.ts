import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type BacteriaFactoryPatchAction, type BacteriaFactoryPatchSnapshot } from '../events/bacteriaAppActions';
import { BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS } from '../models/BacteriaFactoryPatchDeviceState';
import { bacteriaFactoryParameters } from '../useCases/bacteriaParamBridge/bacteriaFactoryParameters';

type Payload = BacteriaFactoryPatchAction['payload'];

function validName(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function validSnapshot(value: unknown): value is BacteriaFactoryPatchSnapshot {
    if (!isRecord(value) || Object.keys(value).length !== 3 || !validName(value.name)) {
        return false;
    }
    const { deviceState, parameterValues } = value;
    if (
        deviceState !== null &&
        !(isRecord(deviceState) && Number.isInteger(deviceState.version) && isRecord(deviceState.data))
    ) {
        return false;
    }
    return (
        isRecord(parameterValues) &&
        Object.entries(parameterValues).every(
            ([key, leaf]) =>
                bacteriaFactoryParameters.isKnownParameter(key) &&
                (leaf === null || (typeof leaf === 'number' && Number.isFinite(leaf)))
        )
    );
}

function validFootprint(before: BacteriaFactoryPatchSnapshot, after: BacteriaFactoryPatchSnapshot): boolean {
    const ids = Object.keys(before.parameterValues);
    return (
        ids.length === Object.keys(after.parameterValues).length &&
        ids.every(
            (id) =>
                Object.hasOwn(after.parameterValues, id) &&
                (before.parameterValues[id] === after.parameterValues[id] ||
                    bacteriaFactoryParameters.isAuthoredParameter(id))
        )
    );
}

function validDeviceIds(value: unknown, deviceId: string): value is readonly string[] {
    return (
        Array.isArray(value) &&
        Array.from(value).every(validName) &&
        new Set(value).size === value.length &&
        value.includes(deviceId)
    );
}

/** A write owns the whole owner list, or no part of the chunk at all. */
function validOwnedDeviceStateFields(value: unknown): value is readonly string[] {
    if (!Array.isArray(value)) {
        return false;
    }
    return (
        value.length === 0 ||
        (value.length === BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS.length &&
            value.every((key, index) => key === BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS[index]))
    );
}

export function validBacteriaFactoryPatchCapture(payload: unknown): payload is Payload {
    if (!isRecord(payload)) {
        return false;
    }
    const hasDeviceStateDataKeys = Object.hasOwn(payload, 'deviceStateDataKeys');
    return (
        Object.keys(payload).length === (hasDeviceStateDataKeys ? 7 : 6) &&
        validName(payload.deviceId) &&
        validName(payload.trackId) &&
        validName(payload.label) &&
        validDeviceIds(payload.deviceIds, payload.deviceId) &&
        validSnapshot(payload.before) &&
        validSnapshot(payload.after) &&
        (!hasDeviceStateDataKeys || validOwnedDeviceStateFields(payload.deviceStateDataKeys)) &&
        validFootprint(payload.before, payload.after)
    );
}

export function invertBacteriaFactoryPatch(action: BacteriaFactoryPatchAction): BacteriaFactoryPatchAction {
    const { before, after } = action.payload;
    return { ...action, payload: { ...action.payload, before: after, after: before } };
}

export function isBacteriaFactoryPatchSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    return (
        action.type === 'setBacteriaFactoryPatch' &&
        validBacteriaFactoryPatchCapture(action.payload) &&
        valuesEqual(inverseAction, invertBacteriaFactoryPatch(action)) &&
        valuesEqual(redoAction, action)
    );
}
