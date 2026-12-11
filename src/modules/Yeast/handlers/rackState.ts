import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { type YeastProcessorSnapshot } from '../events/yeastAppActions';
import { getActiveYeastDeviceId, type YeastProcessorInfo, type YeastState } from '../stores/yeastStore';
import { readYeastDeviceRack } from '../useCases/readYeastDeviceRack';

/** The device whose rack an action edits: the one it names, else the active device. */
export function rackDeviceIdOf(payload: { readonly deviceId?: string }): string | null {
    return payload.deviceId ?? getActiveYeastDeviceId();
}

/** `payload` bound to the device its rack resolved to; with no device to name it stays unbound. */
export function withRackDevice<Payload extends object>(
    payload: Payload,
    deviceId: string | null
): Payload & { deviceId?: string } {
    return deviceId === null ? payload : { ...payload, deviceId };
}

/** Live state of `deviceId`'s rack, or `null` when the store has not hydrated
 *  yet or the device is gone. */
export function readYeastRackState(deviceId: string | null): YeastState | null {
    return readYeastDeviceRack(deviceId);
}

/** The one live processor of `deviceId`'s rack, or `undefined` when the rack is
 *  unreadable or the id is not in it. */
export function findLiveProcessor(deviceId: string | null, processorId: string): YeastProcessorInfo | undefined {
    const state = readYeastDeviceRack(deviceId);
    return state ? findProcessor(state, processorId) : undefined;
}

export function findProcessor(state: YeastState, processorId: string): YeastProcessorInfo | undefined {
    return state.processors.find((candidate) => candidate.id === processorId);
}

export function processorIndex(state: YeastState, processorId: string): number {
    return state.processors.findIndex((candidate) => candidate.id === processorId);
}

/** The rack's processor-id sequence — the only thing `reorderYeastProcessor`'s
 *  guard compares, so a peer editing a parameter never blocks a reorder undo. */
export function processorOrder(state: YeastState): string[] {
    return state.processors.map((processor) => processor.id);
}

/** Move one id from its current position to `toIndex`, returning a new array. */
export function moveProcessorId(order: readonly string[], processorId: string, toIndex: number): string[] {
    const fromIndex = order.indexOf(processorId);
    if (fromIndex < 0 || toIndex < 0 || toIndex >= order.length) {
        return [...order];
    }
    const next = [...order];
    next.splice(fromIndex, 1);
    next.splice(toIndex, 0, processorId);
    return next;
}

/**
 * Structural equality for the snapshot payloads these handlers guard and
 * restore. Both sides are consistently produced JSON-safe data (store reads and
 * describe-time captures, round-tripped through persisted entries verbatim), so
 * a canonical JSON compare sees a peer's param-level edit that a reference
 * compare would miss.
 */
export function isSameSnapshot(left: unknown, right: unknown): boolean {
    return jsonValuesEqual(left, right);
}

/** Empty processor params are the same durable rack state as an omitted map. */
export function isSameProcessorSnapshot(left: YeastProcessorSnapshot, right: YeastProcessorSnapshot): boolean {
    return jsonValuesEqual({ ...left, params: left.params ?? {} }, { ...right, params: right.params ?? {} });
}
