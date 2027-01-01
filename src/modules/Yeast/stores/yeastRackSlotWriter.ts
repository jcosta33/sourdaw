import { type YeastProcessorInfo } from '../models/YeastState';

import { syncProcessorEntities } from './yeastProcessorEntitySync';
import {
    desiredProcessors,
    encodeRack,
    isRecord,
    type MutableRecord,
    type RackCrdtState,
    YEAST_RACK_SCHEMA_VERSION,
} from './yeastRackCodec';
import {
    assertSupportedSlotSchema,
    decodeProcessors,
    isRackCrdtState,
    isSlotCrdtState,
    LEGACY_SHARED_RACK_DEVICE_ID,
    legacySlotToRack,
    parseYeastSlot,
    resolveYeastRackFor,
    type YeastSlotCrdtState,
    YEAST_SLOT_SCHEMA_VERSION,
} from './yeastRackSlotFormat';
import { inspectRawYeastSlot, reconcileYeastSlotConflicts, resolveYeastSlotForWrite } from './yeastSlotConflicts';

export type YeastRackSlotMirror = {
    /** Rack states decoded from the last observed slot value, keyed by device id. */
    decodedRacks: Map<string, RackCrdtState>;
    /** Slot-level state collapsed from concurrent conflicts, until the next write. */
    reconciledSlotState: YeastSlotCrdtState | null;
};

type YeastRackSlotMutation = {
    doc: MutableRecord;
    key: string;
    deviceId: string;
    processors: readonly YeastProcessorInfo[];
};

type YeastRackSlotRemoval = {
    doc: MutableRecord;
    key: string;
    deviceIds: readonly string[];
};

type YeastRackSlotWriterInput = {
    mirror: YeastRackSlotMirror;
    resolveFirstYeastDeviceId: () => string | null;
};

type ReconcileSlotConflicts = (values: readonly unknown[]) => YeastSlotCrdtState;

type ResolveDocSlotInput = {
    doc: MutableRecord;
    key: string;
    reconciledSlotState: YeastSlotCrdtState | null;
    reconcile: ReconcileSlotConflicts;
};

type ApplyRackForDeviceInput = {
    slot: YeastSlotCrdtState;
    deviceId: string;
    processors: readonly YeastProcessorInfo[];
    resolveFirstYeastDeviceId: () => string | null;
};

type RefreshRackMirrorInput = {
    mirror: YeastRackSlotMirror;
    settledRacks: YeastSlotCrdtState | null;
    deviceId: string;
    processors: readonly YeastProcessorInfo[];
    adoptedParkedRack: boolean;
};

type WriteRackSlotMutationInput = {
    mutation: YeastRackSlotMutation;
    mirror: YeastRackSlotMirror;
    reconcileSlotConflicts: ReconcileSlotConflicts;
    resolveFirstYeastDeviceId: () => string | null;
};

type RemoveDeviceRacksInput = {
    mutation: YeastRackSlotRemoval;
    mirror: YeastRackSlotMirror;
    reconcileSlotConflicts: ReconcileSlotConflicts;
};

/**
 * Owns document-side rack mutation and the decoded-slot working state. The adapter shares `mirror` by
 * reference, so restoring a decoder snapshot replaces the fields these operations read.
 */
export function createYeastRackSlotWriter(input: YeastRackSlotWriterInput) {
    const { mirror, resolveFirstYeastDeviceId } = input;

    /**
     * Deterministically reconcile concurrent whole-slot values: each device's
     * rack merges independently with the per-rack entity merge (a legacy
     * concurrent slot merges as the parked rack, so the first device still
     * adopts it after the conflict resolves).
     */
    function reconcileSlotConflicts(values: readonly unknown[]): YeastSlotCrdtState {
        return reconcileYeastSlotConflicts(values, {
            parseSlot: parseYeastSlot,
            legacyDeviceId: LEGACY_SHARED_RACK_DEVICE_ID,
            resolveFirstDeviceId: resolveFirstYeastDeviceId,
            slotSchemaVersion: YEAST_SLOT_SCHEMA_VERSION,
            rackSchemaVersion: YEAST_RACK_SCHEMA_VERSION,
        });
    }

    /**
     * The racks a write into `doc[key]` would find: the reconciled slot when a conflict collapsed one,
     * else the document's own slot, resolved to a device the way `mutateRackSlot` adopts a parked rack.
     */
    function hydratedProcessorsFromDoc(doc: MutableRecord, key: string, deviceId: string): YeastProcessorInfo[] {
        const slot = resolveDocSlot({
            doc,
            key,
            reconciledSlotState: mirror.reconciledSlotState,
            reconcile: reconcileSlotConflicts,
        });
        const decodedRacks = parseYeastSlot(slot ?? doc[key]);
        const rack = resolveYeastRackFor(decodedRacks, deviceId, resolveFirstYeastDeviceId());
        if (rack) {
            return decodeProcessors(rack);
        }
        return [];
    }

    /**
     * Write one device's rack into the slot — the single slot writer, for a write
     * addressed to the device it was authored for (an `active` intent resolved at
     * authoring, or a `device` intent) and never to whatever device is projected
     * at commit.
     *
     * A v2 slot is mutated IN PLACE so entities keep causal identity across
     * writes; a legacy slot (v1 flat rack or pre-v1 array) is restructured to
     * v2 once, parking the shared rack for the first device to adopt.
     */
    function mutateRackSlot(mutation: YeastRackSlotMutation): void {
        writeRackSlotMutation({
            mutation,
            mirror,
            reconcileSlotConflicts,
            resolveFirstYeastDeviceId,
        });
    }

    /**
     * Drop the racks stored under `deviceIds` from the slot. A legacy single-rack slot keys no rack
     * by device, so it has nothing to retire; a v2 slot is mutated in place so every surviving rack
     * keeps its causal identity, and a conflict-collapsed slot is written back as the settled value
     * the same way a rack write settles it.
     */
    function removeDeviceRacks(mutation: YeastRackSlotRemoval): void {
        removeDeviceRacksFromSlot({ mutation, mirror, reconcileSlotConflicts });
    }

    return { reconcileSlotConflicts, hydratedProcessorsFromDoc, mutateRackSlot, removeDeviceRacks };
}

function resolveDocSlot(input: ResolveDocSlotInput): YeastSlotCrdtState | null {
    const { doc, key, reconciledSlotState, reconcile } = input;
    const inspection = inspectRawYeastSlot(doc, key, YEAST_SLOT_SCHEMA_VERSION, isSlotCrdtState);
    if (inspection && (inspection.hasTopLevelConflict || inspection.conflictedRackDeviceIds.length > 0)) {
        return reconcile(inspection.values);
    }
    if (isSlotCrdtState(doc[key])) {
        return null;
    }
    return reconciledSlotState;
}

function applyRackForDevice(input: ApplyRackForDeviceInput): boolean {
    const { slot, deviceId, processors, resolveFirstYeastDeviceId } = input;
    // An Automerge draft clones a value AT ASSIGNMENT TIME. A rack that
    // already lives in the draft is read back as the draft's own object,
    // so syncing entities through it mutates document state; a rack built
    // locally must instead be completed BEFORE it is attached — mutating
    // it afterwards would write nothing to the document.
    const candidateRack = slot.racks[deviceId];
    let existingRack: RackCrdtState | undefined;
    if (isRackCrdtState(candidateRack)) {
        existingRack = candidateRack;
    }
    if (existingRack) {
        if (!isRecord(existingRack.processors)) {
            existingRack.processors = {};
        }
        // Backfills `order` onto every entity, including one that never
        // had it, the first time it is locally mutated — no rack schema
        // bump needed, `order` is additive and every read path tolerates
        // its absence.
        syncProcessorEntities(existingRack.processors, desiredProcessors(processors));
        return false;
    }
    const parked = slot.racks[LEGACY_SHARED_RACK_DEVICE_ID];
    if (isRackCrdtState(parked) && deviceId === resolveFirstYeastDeviceId()) {
        // Adopt the legacy shared rack: it becomes this (first)
        // device's rack and the parked copy is removed, so no second
        // device can ever read it. The parked value is re-encoded to
        // PLAIN data before attaching — an Automerge draft cannot
        // reference an object that already lives in the document, and
        // re-encoding is also what keeps the attachment
        // completed-before-attach (see the comment above).
        slot.racks[deviceId] = legacySlotToRack(parked);
        delete slot.racks[LEGACY_SHARED_RACK_DEVICE_ID];
        const adopted = slot.racks[deviceId];
        if (isRackCrdtState(adopted)) {
            syncProcessorEntities(adopted.processors, desiredProcessors(processors));
        }
        return true;
    }
    const fresh: RackCrdtState = { schemaVersion: YEAST_RACK_SCHEMA_VERSION, processors: {} };
    syncProcessorEntities(fresh.processors, desiredProcessors(processors));
    slot.racks[deviceId] = fresh;
    return false;
}

function refreshRackMirror(input: RefreshRackMirrorInput): void {
    const { mirror, settledRacks, deviceId, processors, adoptedParkedRack } = input;
    // Refresh the decode mirror from what this write just authored: the
    // slot's own projection does NOT re-run after a local-store write
    // (audit CC-1), so `fromCrdt` will not fire again until the next
    // document-origin change — without this, `readRack` and the next
    // `setActiveDevice` projection would serve the rack as of the last
    // hydrate, dropping every edit since. Other devices' racks cannot
    // have changed under this write (it touches only the active key), so
    // keeping their mirror entries is exact.
    if (settledRacks) {
        mirror.decodedRacks = new Map(
            Object.entries(settledRacks.racks).map(([id, rack]) => [id, structuredClone(rack)])
        );
    } else {
        mirror.decodedRacks = new Map(mirror.decodedRacks);
    }
    mirror.decodedRacks.set(deviceId, encodeRack(processors));
    if (adoptedParkedRack) {
        mirror.decodedRacks.delete(LEGACY_SHARED_RACK_DEVICE_ID);
    }
}

function writeRackSlotMutation(input: WriteRackSlotMutationInput): void {
    const { mutation, mirror, reconcileSlotConflicts, resolveFirstYeastDeviceId } = input;
    const { doc, key, deviceId, processors } = mutation;
    const current = doc[key];
    assertSupportedSlotSchema(current);

    const prepared = resolveYeastSlotForWrite({
        doc,
        key,
        current,
        reconciledSlotState: mirror.reconciledSlotState,
        deviceId,
        firstDeviceId: resolveFirstYeastDeviceId(),
        slotSchemaVersion: YEAST_SLOT_SCHEMA_VERSION,
        legacyDeviceId: LEGACY_SHARED_RACK_DEVICE_ID,
        isSlotState: isSlotCrdtState,
        reconcile: reconcileSlotConflicts,
        legacySlotToRack,
        syncTargetRack: (target) => syncProcessorEntities(target, desiredProcessors(processors)),
    });
    mirror.reconciledSlotState = null;

    let adoptedParkedRack = prepared.adoptedParkedRack;
    if (!prepared.resolvedDeviceInPlace) {
        const adopted = applyRackForDevice({
            slot: prepared.slot,
            deviceId,
            processors,
            resolveFirstYeastDeviceId,
        });
        if (adopted) {
            adoptedParkedRack = true;
        }
    }
    if (!prepared.isMutableInPlace) {
        doc[key] = prepared.slot;
    }
    refreshRackMirror({
        mirror,
        settledRacks: prepared.settledRacks,
        deviceId,
        processors,
        adoptedParkedRack,
    });
}

function removeDeviceRacksFromSlot(input: RemoveDeviceRacksInput): void {
    const { mutation, mirror, reconcileSlotConflicts } = input;
    const { doc, key, deviceIds } = mutation;
    const current = doc[key];
    assertSupportedSlotSchema(current);

    const reconciled = resolveDocSlot({
        doc,
        key,
        reconciledSlotState: mirror.reconciledSlotState,
        reconcile: reconcileSlotConflicts,
    });
    const slot = reconciled ?? (isSlotCrdtState(current) ? current : null);
    if (slot === null) {
        return;
    }

    let removed = false;
    for (const deviceId of deviceIds) {
        if (Object.hasOwn(slot.racks, deviceId)) {
            delete slot.racks[deviceId];
            removed = true;
        }
    }
    if (!removed) {
        return;
    }
    if (reconciled !== null) {
        doc[key] = slot;
    }
    mirror.reconciledSlotState = null;
    mirror.decodedRacks = new Map(mirror.decodedRacks);
    for (const deviceId of deviceIds) {
        mirror.decodedRacks.delete(deviceId);
    }
}
