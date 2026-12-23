import { getConflicts, type Doc } from '@automerge/automerge';

export type RawSlotInspection = {
    readonly values: readonly unknown[];
    readonly hasTopLevelConflict: boolean;
    readonly conflictedRackDeviceIds: readonly string[];
};

type MutableRecord = Record<string, unknown>;

type RackEntityLike = { deleted: boolean; value: unknown; order?: number };
type RackLike = { schemaVersion: 1; processors: Record<string, RackEntityLike> };
type SlotLike = { schemaVersion: 2; racks: Record<string, RackLike> };

function isRecord(value: unknown): value is MutableRecord {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareKeys(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

/** Deref Automerge proxies or plain records into fresh plain JS values (`structuredClone` rejects proxies). */
function clonePlainValue(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(clonePlainValue);
    }
    const copy: MutableRecord = {};
    for (const [key, entryValue] of Object.entries(value)) {
        copy[key] = clonePlainValue(entryValue);
    }
    return copy;
}

function clonePlainEntity<TEntity extends RackEntityLike>(entity: TEntity): TEntity {
    return clonePlainValue(entity) as TEntity;
}

function clonePlainRack<TRack extends RackLike>(rack: TRack): TRack {
    return clonePlainValue(rack) as TRack;
}

function clonePlainSlot<TSlot extends SlotLike>(slot: TSlot): TSlot {
    return clonePlainValue(slot) as TSlot;
}

/** Read multi-branch Automerge conflicts on `container[prop]` in deterministic key order. */
export function readAutomergeConflicts(container: unknown, prop: string): readonly unknown[] | null {
    if (!isRecord(container)) {
        return null;
    }
    let conflicts: Record<string, unknown> | undefined;
    try {
        conflicts = getConflicts(container as Doc<MutableRecord>, prop);
    } catch {
        return null;
    }
    if (!conflicts) {
        return null;
    }
    const entries = Object.entries(conflicts);
    if (entries.length <= 1) {
        return null;
    }
    entries.sort(([leftKey], [rightKey]) => compareKeys(leftKey, rightKey));
    return entries.map(([, value]) => value);
}

/**
 * Inspect both top-level slot conflicts (`doc[key]`) and nested per-device rack
 * conflicts (`doc[key].racks[deviceId]`).
 *
 * When a v2 slot has nested rack conflicts, emits the unconflicted subset plus
 * one synthetic partial v2 slot per conflict branch in sorted key order so the
 * existing per-rack entity merge reconciles every branch deterministically.
 */
export function inspectRawYeastSlot(
    document: Readonly<Record<string, unknown>>,
    key: string,
    slotSchemaVersion: number,
    isSlotState: (value: unknown) => value is { schemaVersion: number; racks: Record<string, unknown> }
): RawSlotInspection | undefined {
    const rawValue = document[key];
    if (rawValue === undefined) {
        return undefined;
    }
    const topLevelConflicts = readAutomergeConflicts(document, key);
    const hasTopLevelConflict = topLevelConflicts !== null;
    const slotCandidates = topLevelConflicts ?? [rawValue];

    const values: unknown[] = [];
    const conflictedIds = new Set<string>();

    for (const slot of slotCandidates) {
        if (!isSlotState(slot)) {
            values.push(slot);
            continue;
        }
        const nonConflictedRacks: Record<string, unknown> = {};
        const nestedBranches: { deviceId: string; branches: readonly unknown[] }[] = [];
        for (const deviceId of Object.keys(slot.racks).sort(compareKeys)) {
            const rackConflicts = readAutomergeConflicts(slot.racks, deviceId);
            if (rackConflicts) {
                conflictedIds.add(deviceId);
                nestedBranches.push({ deviceId, branches: rackConflicts });
            } else {
                nonConflictedRacks[deviceId] = slot.racks[deviceId];
            }
        }
        if (nestedBranches.length === 0) {
            values.push(slot);
            continue;
        }
        values.push({ schemaVersion: slotSchemaVersion, racks: nonConflictedRacks });
        for (const { deviceId, branches } of nestedBranches) {
            for (const branch of branches) {
                values.push({ schemaVersion: slotSchemaVersion, racks: { [deviceId]: branch } });
            }
        }
    }

    return {
        values,
        hasTopLevelConflict,
        conflictedRackDeviceIds: [...conflictedIds].sort(compareKeys),
    };
}

function mergeEntityRecords<TEntity extends RackEntityLike>(
    target: Record<string, TEntity>,
    source: Record<string, TEntity>
): void {
    for (const key of Object.keys(source).sort(compareKeys)) {
        const incoming = source[key];
        if (!incoming) {
            continue;
        }
        const existing = target[key];
        if (existing?.deleted === true) {
            continue;
        }
        if (!existing || incoming.deleted === true) {
            target[key] = clonePlainEntity(incoming);
        }
    }
}

/**
 * Deterministically reconcile concurrent whole-slot and nested-rack values.
 * When a legacy parked rack coexists with an already-materialized rack for the
 * first device, the first device's rack merges first so its edits and
 * tombstones win over the untouched parked copy, and the parked key is dropped.
 */
export function reconcileYeastSlotConflicts<TRack extends RackLike, TSlot extends SlotLike>(
    values: readonly unknown[],
    options: {
        parseSlot: (value: unknown) => Map<string, TRack>;
        legacyDeviceId: string;
        resolveFirstDeviceId: () => string | null;
        slotSchemaVersion: TSlot['schemaVersion'];
        rackSchemaVersion: TRack['schemaVersion'];
    }
): TSlot {
    const { parseSlot, legacyDeviceId, resolveFirstDeviceId, slotSchemaVersion, rackSchemaVersion } = options;
    const merged = new Map<string, TRack>();
    for (const value of values) {
        for (const [deviceId, rack] of parseSlot(value)) {
            const existing = merged.get(deviceId);
            if (!existing) {
                merged.set(deviceId, clonePlainRack(rack));
                continue;
            }
            const combined = { schemaVersion: rackSchemaVersion, processors: {} } as TRack;
            mergeEntityRecords(combined.processors, existing.processors);
            mergeEntityRecords(combined.processors, rack.processors);
            merged.set(deviceId, combined);
        }
    }
    const parked = merged.get(legacyDeviceId);
    if (parked) {
        const firstDeviceId = resolveFirstDeviceId();
        const firstRack = firstDeviceId === null ? undefined : merged.get(firstDeviceId);
        if (firstDeviceId !== null && firstRack) {
            const combined = { schemaVersion: rackSchemaVersion, processors: {} } as TRack;
            mergeEntityRecords(combined.processors, firstRack.processors);
            mergeEntityRecords(combined.processors, parked.processors);
            merged.set(firstDeviceId, combined);
            merged.delete(legacyDeviceId);
        }
    }
    return { schemaVersion: slotSchemaVersion, racks: Object.fromEntries(merged) } as TSlot;
}

/**
 * Resolve nested `racks[deviceId]` conflicts in place on a v2 slot draft.
 * Writes the target device's rack as a completed plain object before attaching
 * it so Automerge stores the merged result and clears the nested conflict.
 */
export function applyNestedRackConflicts<TRack extends RackLike, TSlot extends SlotLike>(input: {
    slot: TSlot;
    mergedSlot: TSlot;
    conflictedIds: readonly string[];
    targetDeviceId: string;
    legacyDeviceId: string;
    syncTargetRack: (processors: TRack['processors']) => void;
}): { resolvedDeviceInPlace: boolean; adoptedParkedRack: boolean } {
    const { slot, mergedSlot, conflictedIds, targetDeviceId, legacyDeviceId, syncTargetRack } = input;
    let resolvedDeviceInPlace = false;
    let adoptedParkedRack = false;
    for (const conflictedId of conflictedIds) {
        const mergedRack = mergedSlot.racks[conflictedId];
        if (!mergedRack) {
            continue;
        }
        if (conflictedId === targetDeviceId) {
            const resolved = clonePlainRack(mergedRack);
            syncTargetRack(resolved.processors);
            slot.racks[targetDeviceId] = resolved;
            resolvedDeviceInPlace = true;
        } else {
            slot.racks[conflictedId] = clonePlainRack(mergedRack);
        }
    }
    if (slot.racks[legacyDeviceId] !== undefined && mergedSlot.racks[legacyDeviceId] === undefined) {
        delete slot.racks[legacyDeviceId];
        adoptedParkedRack = true;
    }
    return { resolvedDeviceInPlace, adoptedParkedRack };
}

/**
 * Prepare a Yeast slot draft for a device write, resolving any live top-level
 * or nested rack conflicts (or a cached reconciled slot on a legacy doc) first.
 */
export function resolveYeastSlotForWrite<TRack extends RackLike, TSlot extends SlotLike>(input: {
    doc: MutableRecord;
    key: string;
    current: unknown;
    reconciledSlotState: TSlot | null;
    deviceId: string;
    slotSchemaVersion: TSlot['schemaVersion'];
    legacyDeviceId: string;
    isSlotState: (value: unknown) => value is TSlot;
    reconcile: (values: readonly unknown[]) => TSlot;
    legacySlotToRack: (value: unknown) => TRack;
    syncTargetRack: (processors: TRack['processors']) => void;
}): {
    slot: TSlot;
    isMutableInPlace: boolean;
    settledRacks: TSlot | null;
    resolvedDeviceInPlace: boolean;
    adoptedParkedRack: boolean;
} {
    const { doc, key, current, reconciledSlotState, deviceId, slotSchemaVersion, legacyDeviceId, isSlotState } = input;
    const inspection = inspectRawYeastSlot(doc, key, slotSchemaVersion, isSlotState);
    if (inspection?.hasTopLevelConflict) {
        const slot = input.reconcile(inspection.values);
        return {
            slot,
            isMutableInPlace: false,
            settledRacks: slot,
            resolvedDeviceInPlace: false,
            adoptedParkedRack: false,
        };
    }
    if (reconciledSlotState !== null && !isSlotState(current)) {
        const slot = clonePlainSlot(reconciledSlotState);
        return {
            slot,
            isMutableInPlace: false,
            settledRacks: slot,
            resolvedDeviceInPlace: false,
            adoptedParkedRack: false,
        };
    }
    if (isSlotState(current)) {
        return resolveExistingV2Slot({
            slot: current,
            inspection,
            deviceId,
            legacyDeviceId,
            reconcile: input.reconcile,
            syncTargetRack: input.syncTargetRack,
        });
    }
    const slot = { schemaVersion: slotSchemaVersion, racks: {} } as TSlot;
    if (isRecord(current) && (isRecord(current.processors) || Array.isArray(current.processors))) {
        slot.racks[legacyDeviceId] = input.legacySlotToRack(current);
    }
    return {
        slot,
        isMutableInPlace: false,
        settledRacks: null,
        resolvedDeviceInPlace: false,
        adoptedParkedRack: false,
    };
}

function resolveExistingV2Slot<TRack extends RackLike, TSlot extends SlotLike>(input: {
    slot: TSlot;
    inspection: RawSlotInspection | undefined;
    deviceId: string;
    legacyDeviceId: string;
    reconcile: (values: readonly unknown[]) => TSlot;
    syncTargetRack: (processors: TRack['processors']) => void;
}): {
    slot: TSlot;
    isMutableInPlace: boolean;
    settledRacks: TSlot | null;
    resolvedDeviceInPlace: boolean;
    adoptedParkedRack: boolean;
} {
    const { slot, inspection, deviceId, legacyDeviceId, reconcile, syncTargetRack } = input;
    if (inspection && inspection.conflictedRackDeviceIds.length > 0) {
        const mergedSlot = reconcile(inspection.values);
        const applied = applyNestedRackConflicts({
            slot,
            mergedSlot,
            conflictedIds: inspection.conflictedRackDeviceIds,
            targetDeviceId: deviceId,
            legacyDeviceId,
            syncTargetRack,
        });
        return { slot, isMutableInPlace: true, settledRacks: mergedSlot, ...applied };
    }
    return {
        slot,
        isMutableInPlace: true,
        settledRacks: null,
        resolvedDeviceInPlace: false,
        adoptedParkedRack: false,
    };
}
