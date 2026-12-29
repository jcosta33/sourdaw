import { type AppAction } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type Device } from './Track';

type Action = Extract<AppAction, { type: 'setDeviceState' }>;

function hasExactKeys(value: object, keys: readonly string[]): boolean {
    const ownKeys = Reflect.ownKeys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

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
        isRecord(value) && Object.getPrototypeOf(value) === Object.prototype && hasExactKeys(value, ['version', 'data']) &&
        typeof value.version === 'number' && Number.isFinite(value.version) &&
        Object.hasOwn(value, 'data') && isRecord(value.data) && isJsonValue(value.data)
    );
}

export function matchesDeviceStatePrecondition(device: Device | undefined, action: Action): boolean {
    const { precondition, state } = action.payload;
    if (!Object.hasOwn(action.payload, 'precondition')) {
        return true;
    }
    if (
        !device || !hasExactKeys(action.payload, ['deviceId', 'state', 'precondition']) ||
        !isRecord(precondition) || Object.getPrototypeOf(precondition) !== Object.prototype ||
        !hasExactKeys(precondition, ['trackId', 'version', 'before']) ||
        typeof precondition.trackId !== 'string' || !precondition.trackId ||
        typeof precondition.version !== 'number' || !Number.isFinite(precondition.version) || !isChunk(state) ||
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
