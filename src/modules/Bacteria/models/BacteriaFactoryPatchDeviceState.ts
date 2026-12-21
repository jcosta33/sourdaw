import { type DeviceStateChunkSnapshot } from '#/modules/Arrangement/events';
import { valuesEqual } from '#/utils/structuralEquality';

const MOD_ASSIGNMENTS_KEY = 'modAssignments';

/** The only shared-chunk field a factory patch owns; sibling metadata is independent. */
export const BACTERIA_FACTORY_OWNED_DEVICE_STATE_FIELDS = [MOD_ASSIGNMENTS_KEY] as const;

function withoutModAssignments(data: DeviceStateChunkSnapshot['data']): DeviceStateChunkSnapshot['data'] {
    return Object.fromEntries(Object.entries(data).filter(([key]) => key !== MOD_ASSIGNMENTS_KEY));
}

type ModAssignmentsField = { value: DeviceStateChunkSnapshot['data'][string] };

function readModAssignmentsField(chunk: DeviceStateChunkSnapshot | null): ModAssignmentsField | null {
    if (chunk === null) {
        return null;
    }
    const value = chunk.data[MOD_ASSIGNMENTS_KEY];
    return value === undefined ? null : { value };
}

/**
 * Factory selection owns only the `modAssignments` field of the shared
 * `deviceState` chunk. Sibling keys such as `snapshots` and `exportMetadata`
 * are independent persisted metadata and may change after the selection was
 * captured without invalidating its precondition.
 */
export function bacteriaFactoryModAssignmentsMatch(
    current: DeviceStateChunkSnapshot | null,
    expected: DeviceStateChunkSnapshot | null
): boolean {
    const currentField = readModAssignmentsField(current);
    const expectedField = readModAssignmentsField(expected);
    if (currentField === null || expectedField === null) {
        return currentField === expectedField;
    }
    return valuesEqual(currentField.value, expectedField.value);
}

/**
 * Write the captured `modAssignments` field into the current chunk while
 * carrying every sibling key the current chunk already holds. The current
 * chunk disappears only when removing the field leaves no data behind.
 */
export function carryBacteriaFactoryModAssignments(
    current: DeviceStateChunkSnapshot | null,
    next: DeviceStateChunkSnapshot | null
): DeviceStateChunkSnapshot | null {
    const nextField = readModAssignmentsField(next);
    if (next === null || nextField === null) {
        if (current === null || readModAssignmentsField(current) === null) {
            return current;
        }
        const siblings = withoutModAssignments(current.data);
        return Object.keys(siblings).length === 0 ? null : { version: current.version, data: siblings };
    }
    const siblings = current === null ? {} : withoutModAssignments(current.data);
    return {
        version: next.version,
        data: {
            ...siblings,
            [MOD_ASSIGNMENTS_KEY]: nextField.value,
        },
    };
}
