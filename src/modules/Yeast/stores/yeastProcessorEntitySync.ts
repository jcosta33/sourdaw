import { isRecord } from '#/utils/structuralEquality';

import { type YeastProcessorInfo } from '../models/YeastState';

type MutableRecord = Record<string, unknown>;

function replaceIfChanged(target: MutableRecord, key: string, value: unknown): void {
    if (JSON.stringify(target[key]) !== JSON.stringify(value)) {
        target[key] = value;
    }
}

function syncProcessorParams(target: MutableRecord, params: Record<string, number> | undefined): void {
    // Concurrent assignments of `params` last-writer-win. Concurrent inserts
    // into one existing map merge. Never delete the field: clearing keys
    // must leave the empty map so a later first-key race cannot reopen.
    if (!isRecord(target.params)) {
        target.params = {};
    }
    const current = target.params;
    if (!isRecord(current)) {
        return;
    }
    const incoming = params ?? {};

    for (const key of Object.keys(current)) {
        if (!Object.hasOwn(incoming, key)) {
            delete current[key];
        }
    }
    for (const [key, value] of Object.entries(incoming)) {
        replaceIfChanged(current, key, value);
    }
}

function syncProcessorValue(target: MutableRecord, processor: YeastProcessorInfo): void {
    replaceIfChanged(target, 'id', processor.id);
    replaceIfChanged(target, 'type', processor.type);
    replaceIfChanged(target, 'name', processor.name);
    replaceIfChanged(target, 'bypassed', processor.bypassed);
    syncProcessorParams(target, processor.params);
}

/**
 * Brings a rack's entity record to `desired`: processors absent from it are tombstoned, present ones are
 * revived, re-ordered and field-synced in place so entities keep their causal identity. `desired` is
 * already normalized, and its order IS the target order.
 */
export function syncProcessorEntities(current: MutableRecord, desired: readonly YeastProcessorInfo[]): void {
    const desiredIds = new Set(desired.map((processor) => processor.id));
    for (const [id, entity] of Object.entries(current)) {
        if (!desiredIds.has(id) && isRecord(entity) && entity.deleted !== true) {
            entity.deleted = true;
        }
    }
    for (const [index, processor] of desired.entries()) {
        const entity = current[processor.id];
        if (!isRecord(entity) || !isRecord(entity.value)) {
            current[processor.id] = { deleted: false, order: index, value: { ...processor, params: {} } };
            const created = current[processor.id];
            if (isRecord(created) && isRecord(created.value)) {
                syncProcessorParams(created.value, processor.params);
            }
            continue;
        }
        if (entity.deleted !== false) {
            entity.deleted = false;
        }
        // Every commit re-asserts order from the current desired position —
        // this is what actually makes a reorder (or a v1 entity that never
        // had one) converge, not just a brand-new entity.
        replaceIfChanged(entity, 'order', index);
        syncProcessorValue(entity.value, processor);
    }
}
