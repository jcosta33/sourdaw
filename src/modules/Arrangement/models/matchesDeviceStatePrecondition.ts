import { type AppAction } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type Device } from './Track';

type Action = Extract<AppAction, { type: 'setDeviceState' }>;

function isJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return true;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value);
    }
    if (typeof value !== 'object' || ancestors.has(value)) {
        return false;
    }
    ancestors.add(value);
    let valid: boolean;
    if (Array.isArray(value)) {
        valid = true;
        for (let index = 0; index < value.length; index++) {
            if (!Object.hasOwn(value, index) || !isJsonValue(value[index], ancestors)) {
                valid = false;
                break;
            }
        }
    } else {
        valid = Object.getPrototypeOf(value) === Object.prototype &&
            Object.values(value).every((child: unknown) => isJsonValue(child, ancestors));
    }
    ancestors.delete(value);
    return valid;
}

function isChunk(value: unknown): value is { version: number; data: Record<string, unknown> } {
    return (
        isRecord(value) && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 2 &&
        Object.hasOwn(value, 'version') && Number.isInteger(value.version) &&
        Object.hasOwn(value, 'data') && isRecord(value.data) && isJsonValue(value.data)
    );
}

export function matchesDeviceStatePrecondition(device: Device | undefined, action: Action): boolean {
    const { precondition, state } = action.payload;
    if (!Object.hasOwn(action.payload, 'precondition')) {
        return true;
    }
    if (
        !device || !isRecord(precondition) || Object.getPrototypeOf(precondition) !== Object.prototype ||
        Object.keys(precondition).length !== 3 || !Object.hasOwn(precondition, 'trackId') ||
        typeof precondition.trackId !== 'string' || !precondition.trackId ||
        !Object.hasOwn(precondition, 'version') || !Number.isInteger(precondition.version) || !isChunk(state) ||
        state.version !== precondition.version || !Object.hasOwn(precondition, 'before')
    ) {
        return false;
    }
    if (precondition.before === null) {
        return !Object.hasOwn(device, 'deviceState');
    }
    return (
        isChunk(precondition.before) &&
        precondition.before.version === precondition.version && valuesEqual(device.deviceState, precondition.before)
    );
}
