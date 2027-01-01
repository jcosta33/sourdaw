import { type AppAction } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type Device } from './Track';

type Action = Extract<AppAction, { type: 'setDeviceState' }>;

function hasExactKeys(value: object, keys: readonly string[]): boolean {
    const ownKeys = Reflect.ownKeys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isJsonContainer(value: object, ancestors: Set<object>): boolean {
    if (!Array.isArray(value)) {
        return (
            Object.getPrototypeOf(value) === Object.prototype &&
            Object.values(value).every((child: unknown) => isJsonValue(child, ancestors))
        );
    }
    for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index) || !isJsonValue(value[index], ancestors)) {
            return false;
        }
    }
    return true;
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
    const valid = isJsonContainer(value, ancestors);
    ancestors.delete(value);
    return valid;
}

function isChunk(value: unknown): value is { version: number; data: Record<string, unknown> } {
    return (
        isRecord(value) &&
        Object.getPrototypeOf(value) === Object.prototype &&
        hasExactKeys(value, ['version', 'data']) &&
        typeof value.version === 'number' &&
        Number.isFinite(value.version) &&
        Object.hasOwn(value, 'data') &&
        isRecord(value.data) &&
        isJsonValue(value.data)
    );
}

function validGuardedPayload(payload: Action['payload']): boolean {
    const { precondition, state } = payload;
    if (!hasExactKeys(payload, ['deviceId', 'state', 'precondition']) || !isRecord(precondition)) {
        return false;
    }
    if (
        Object.getPrototypeOf(precondition) !== Object.prototype ||
        !hasExactKeys(precondition, ['trackId', 'version', 'before'])
    ) {
        return false;
    }
    if (typeof precondition.trackId !== 'string' || !precondition.trackId) {
        return false;
    }
    return (
        typeof precondition.version === 'number' &&
        Number.isFinite(precondition.version) &&
        isChunk(state) &&
        state.version === precondition.version
    );
}

export function matchesDeviceStatePrecondition(device: Device | undefined, action: Action): boolean {
    const { precondition } = action.payload;
    if (!Object.hasOwn(action.payload, 'precondition')) {
        return true;
    }
    if (!device || !precondition || !validGuardedPayload(action.payload)) {
        return false;
    }
    if (precondition.before === null) {
        return !Object.hasOwn(device, 'deviceState');
    }
    return (
        isChunk(precondition.before) &&
        precondition.before.version === precondition.version &&
        valuesEqual(device.deviceState, precondition.before)
    );
}
