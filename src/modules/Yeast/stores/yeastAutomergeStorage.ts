import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { type StorageAdapter } from '#/infra/store/storage/types';
import { valuesEqual } from '#/utils/structuralEquality';

import { type YeastProcessorInfo, type YeastState } from '../models/YeastState';

import { rebasePendingYeastState } from './rebasePendingYeastState';
import { syncProcessorEntities } from './yeastProcessorEntitySync';
import {
    desiredProcessors,
    encodeRack,
    isRecord,
    normalizeProcessors,
    YEAST_RACK_SCHEMA_VERSION,
    type MutableRecord,
    type RackCrdtState,
    type YeastProcessorEntity,
} from './yeastRackCodec';
import {
    applyRackWriteIntents,
    lastDeviceRackWrite,
    rebaseRackWriteIntents,
    type RackWriteIntent,
    writtenRackDeviceIds,
} from './yeastRackWriteIntents';
import { inspectRawYeastSlot, reconcileYeastSlotConflicts, resolveYeastSlotForWrite } from './yeastSlotConflicts';

// ── Wire format ───────────────────────────────────────────────────────────────
//
// The `yeast` slot is keyed by device instance: one rack per Yeast device, the
// same one-slot/id-keyed-map shape `gainEnvelopes` (clip id) and `vcaGroups`
// use. Before v2 the slot held a single project-wide rack, so every Yeast
// device shared one rack (issue #2422: adding, reordering, or bypassing on one
// track did the same to every other track's Yeast).
//
// Slot schema history:
// - pre-v1: `{ processors: YeastProcessorInfo[] }` (array of processors)
// - v1: `{ schemaVersion: 1, processors: Record<processorId, Entity> }`
// - v2 (current): `{ schemaVersion: 2, racks: Record<deviceId, RackCrdtState> }`,
//   where each rack keeps the v1 shape byte-for-byte.
//
// Unlike the additive `order` backfill documented on the rack codec below, the
// v1 → v2 change is NOT additive — a v1 build cannot read a v2 slot — so the
// slot version IS bumped: an older build hitting a v2 slot fails loudly on
// hydrate with `Unsupported Yeast CRDT schema version` rather than silently
// writing a flat rack back over the device-keyed one and destroying every
// other device's rack for every peer. The migration direction is the opposite
// one: THIS build still reads a v1 slot (every project saved before #2422)
// and parks its single rack for the first device to adopt — see
// {@link LEGACY_SHARED_RACK_DEVICE_ID}.
const YEAST_SLOT_SCHEMA_VERSION = 2;
/** The root-document key every Yeast rack is stored under. */
const YEAST_SLOT_KEY = 'yeast';

/**
 * Home for the rack of a legacy single-rack slot until a Yeast device claims
 * it. A v1/pre-v1 slot decodes to this key because decode cannot know device
 * ids; reads and writes adopt it for the FIRST Yeast device (see
 * {@link resolveRackFor}) and a write materializes it under that device's id,
 * so the legacy rack is attached to exactly one instance, never shared.
 */
export const LEGACY_SHARED_RACK_DEVICE_ID = '__legacy_shared_rack__';

/** Empty Yeast rack — the store's seed value and its projection default. */
export const defaultYeastState: YeastState = {
    processors: [],
    uiLevel: 1,
};

type YeastSlotCrdtState = {
    schemaVersion: typeof YEAST_SLOT_SCHEMA_VERSION;
    racks: Record<string, RackCrdtState>;
};

function compareEntityKeys(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

function isRackCrdtState(value: unknown): value is RackCrdtState {
    return isRecord(value) && value.schemaVersion === YEAST_RACK_SCHEMA_VERSION && isRecord(value.processors);
}

/**
 * A v2 slot: `schemaVersion: 2` with a `racks` record. Anything else that
 * carries a `schemaVersion` is refused (see the slot history comment above).
 */
function isSlotCrdtState(value: unknown): value is YeastSlotCrdtState {
    return isRecord(value) && value.schemaVersion === YEAST_SLOT_SCHEMA_VERSION && isRecord(value.racks);
}

/**
 * One device's rack exactly as a root document stores it — undecoded, so the
 * read touches no adapter state — or `undefined` when the slot holds none for
 * that device. A slot not keyed by device (a legacy single rack, or a format
 * this build cannot read) stands whole for every device's rack, since any
 * device may adopt it.
 */
export function readStoredYeastRack(rootDocument: Readonly<Record<string, unknown>>, deviceId: string): unknown {
    const slot = rootDocument[YEAST_SLOT_KEY];
    if (isSlotCrdtState(slot)) {
        return slot.racks[deviceId];
    }
    return slot;
}

/**
 * Whether a root document stores a rack keyed by this device. Only a v2 slot keys racks by
 * device; on a legacy slot no device has one, and every device may adopt the legacy rack.
 */
export function holdsKeyedYeastRack(rootDocument: Readonly<Record<string, unknown>>, deviceId: string): boolean {
    const slot = rootDocument[YEAST_SLOT_KEY];
    return isSlotCrdtState(slot) && deviceId !== LEGACY_SHARED_RACK_DEVICE_ID && slot.racks[deviceId] !== undefined;
}

/**
 * Whether a root document holds a rack keyed by no device: a legacy single-rack slot, or the
 * legacy rack a v2 slot still parks. The first Yeast device in project order adopts it.
 */
export function holdsLegacyYeastRack(rootDocument: Readonly<Record<string, unknown>>): boolean {
    const slot = rootDocument[YEAST_SLOT_KEY];
    if (slot === undefined || slot === null) {
        return false;
    }
    return !isSlotCrdtState(slot) || slot.racks[LEGACY_SHARED_RACK_DEVICE_ID] !== undefined;
}

/**
 * Slot versions this build reads: v2 (current) and v1 (the project-wide
 * single-rack slot main ships — the migration source, parked by
 * {@link parseSlot}). A versionless record is pre-v1 and also parks. Anything
 * else is a future format this build cannot interpret; failing loudly beats
 * writing a flattened rack back over it.
 */
function isSupportedLegacySlotVersion(version: unknown): boolean {
    return version === YEAST_SLOT_SCHEMA_VERSION || version === 1;
}

function assertSupportedSlotSchema(value: unknown): void {
    if (!isRecord(value) || !Object.hasOwn(value, 'schemaVersion')) {
        return;
    }
    if (!isSupportedLegacySlotVersion(value.schemaVersion)) {
        throw new Error(`Unsupported Yeast CRDT schema version: ${String(value.schemaVersion)}`);
    }
}

function assertSupportedRackSchema(value: unknown): void {
    if (!isRecord(value) || !Object.hasOwn(value, 'schemaVersion')) {
        return;
    }
    if (typeof value.schemaVersion !== 'number' || value.schemaVersion !== YEAST_RACK_SCHEMA_VERSION) {
        throw new Error(`Unsupported Yeast rack CRDT schema version: ${String(value.schemaVersion)}`);
    }
}

/** An entity's `order`, or +Infinity for a v1 entity that never had one — sorted to the end, then by id. */
function entityOrder(entity: YeastProcessorEntity): number {
    return typeof entity.order === 'number' ? entity.order : Number.POSITIVE_INFINITY;
}

/**
 * Total order: two order-less entities both fall back to +Infinity, and
 * `Infinity - Infinity` is `NaN` — a delta-based comparator returns NaN for
 * that pair, which ECMA-262 SortCompare coerces to +0, so every order-less
 * pair would compare equal and the stable sort would fall through to
 * Automerge's internal map key order (add order) instead of ever reaching
 * the id tiebreak below. Comparing with explicit `<`/`>` first makes
 * `Infinity === Infinity` take the id branch instead.
 */
function compareEntities(left: [string, YeastProcessorEntity], right: [string, YeastProcessorEntity]): number {
    const leftOrder = entityOrder(left[1]);
    const rightOrder = entityOrder(right[1]);
    if (leftOrder < rightOrder) {
        return -1;
    }
    if (leftOrder > rightOrder) {
        return 1;
    }
    return compareEntityKeys(left[0], right[0]);
}

/**
 * Decode one rack's live processors. A rack that is not a v1 rack record is
 * read through the legacy lenient path (the pre-v1 processor array), which is
 * also how a parked legacy slot's rack is decoded.
 */
function decodeProcessors(value: unknown): YeastProcessorInfo[] {
    assertSupportedRackSchema(value);
    if (isRackCrdtState(value)) {
        const live = Object.entries(value.processors).filter(
            (entry): entry is [string, YeastProcessorEntity] => isRecord(entry[1]) && entry[1].deleted === false
        );
        live.sort(compareEntities);
        return normalizeProcessors(live.map(([, entity]) => entity.value));
    }
    if (!isRecord(value)) {
        return [];
    }
    if (Array.isArray(value.processors)) {
        return normalizeProcessors(value.processors);
    }
    if (isRecord(value.processors)) {
        const live = Object.entries(value.processors).filter(
            (entry): entry is [string, YeastProcessorEntity] => isRecord(entry[1]) && entry[1].deleted === false
        );
        live.sort(compareEntities);
        return normalizeProcessors(live.map(([, entity]) => entity.value));
    }
    return [];
}

/** Coerce a legacy single-rack slot value into the rack shape it ships forward as. */
function legacySlotToRack(value: unknown): RackCrdtState {
    // Re-encode through the normalizing decoder: entities keep causal
    // identity only for ids that survive validation, and ids the decoder
    // drops were unreadable to every reader anyway.
    return encodeRack(decodeProcessors(value));
}

/** The adapter's closure state a command-preview scope must swap out, never share with the live document. */
type YeastDecoderState = {
    readonly decodedRacks: Map<string, RackCrdtState>;
    readonly reconciledSlotState: YeastSlotCrdtState | null;
    readonly projectedView: { readonly deviceId: string | null } | undefined;
};

export type YeastAutomergeStorageInput = {
    /** The owning store's current view — read to carry session-only fields across a decode. */
    getLocalState: () => YeastState | null;
    /** Which device instance the adapter's `YeastState` view reflects. */
    getActiveDeviceId: () => string | null;
    /** True while a change to the active device may not yet have reached `setActiveDevice`. */
    isActiveDeviceChangeDeferred: () => boolean;
    /** First Yeast device id in the project — the owner a legacy shared rack migrates to. */
    resolveFirstYeastDeviceId: () => string | null;
};

export type YeastAutomergeStorageView = {
    storage: StorageAdapter<YeastState>;
    /** Settle only this view's pending unscoped rack edit before its device identity moves. */
    flushPendingRackWrite(): void;
    /**
     * Switch which device's rack the view reflects WITHOUT authoring a write:
     * the new rack is decoded from the slot state this adapter already holds.
     * A device switch never edits shared truth — the next real mutation
     * writes the (identical) rack back under the new device's key.
     */
    setActiveDevice(deviceId: string | null): void;
    /**
     * The device the view currently reflects. It trails the active device until the device-switch
     * projection runs (store notifications are deferred inside a batch), and it is the device an
     * unnamed write is authored for.
     */
    viewedDeviceId(): string | null;
    /**
     * One device's rack, independent of which device is active, with its newest pending write laid over
     * it. For a device the view is not showing, inside a transaction that is the transaction's own writes
     * and the unscoped write's, never another open transaction's; outside every transaction it is every
     * pending write. The viewed device is the exception: its rack is the store's live value, which every
     * owner shares, so it can include another open transaction's uncommitted edit. Outside every
     * transaction a view switch to a device therefore shows that device's newest pending write from another
     * open transaction; if the musician then edits a processor only that write holds and that transaction
     * rolls back, the processor persists through the edit, because the rebase compares whole processors
     * (#8671).
     */
    readRack(deviceId: string): YeastState;
    /**
     * Run `write` (a store `set`) so the write it authors also puts `processors` under `deviceId`'s
     * key, without moving the active device or the visible rack.
     */
    withRackWrittenForDevice(deviceId: string, processors: readonly YeastProcessorInfo[], write: () => void): void;
    /**
     * Run `write` (a store `set`) so the write it authors drops the racks stored under `deviceIds`
     * from the document slot — the maintenance write for racks no track, device or undo entry can
     * reach any more. It edits no rack and writes no processors.
     */
    withRacksRemoved(deviceIds: readonly string[], write: () => void): void;
    /**
     * Every device id the adapter holds a rack for — document-decoded and
     * locally written alike, including the parked legacy key. The union the
     * whole-project readers (groove-assignment reconcile) iterate; unlike a
     * track-store enumeration it also covers devices that live only in
     * stored arrangements.
     */
    listRackDeviceIds(): string[];
};

export function createYeastAutomergeStorage(input: YeastAutomergeStorageInput): YeastAutomergeStorageView {
    const { getLocalState, getActiveDeviceId, isActiveDeviceChangeDeferred, resolveFirstYeastDeviceId } = input;
    /** The device the view reflects: the one a write authored now is for. */
    function authoringDeviceId(): string | null {
        return projectedView === undefined ? getActiveDeviceId() : projectedView.deviceId;
    }

    /** The device-addressed rack write being authored, read by the write-metadata capture. */
    let deviceRackWriteInProgress: Extract<RackWriteIntent, { kind: 'device' }> | null = null;
    /** The racks being retired by the maintenance write being authored, read by the write-metadata capture. */
    let racksRemovalInProgress: readonly string[] | null = null;
    /** Stamps each intent with its place in the order every owner's writes were authored. */
    let lastWriteSequence = 0;
    function nextWriteSequence(): number {
        lastWriteSequence += 1;
        return lastWriteSequence;
    }
    /** Rack states decoded from the last observed slot value, keyed by device id. */
    let decodedRacks = new Map<string, RackCrdtState>();
    /** Slot-level state collapsed from concurrent conflicts, until the next write. */
    let reconciledSlotState: YeastSlotCrdtState | null = null;

    /**
     * MIGRATION RULE (issue #2422): a legacy single-rack slot belongs to the
     * FIRST Yeast device instance. Decode parks it under the reserved legacy
     * key; a device with no rack of its own reads the parked rack only while
     * it is the first instance, and the first write through that device
     * materializes the rack under its id (removing the parked copy), so the
     * legacy rack opens attached to exactly one device — never shared, never
     * silently dropped.
     */
    function resolveRackFor(
        deviceId: string | null,
        racks: ReadonlyMap<string, RackCrdtState> = decodedRacks
    ): RackCrdtState | undefined {
        if (deviceId === null) {
            return undefined;
        }
        const own = racks.get(deviceId);
        if (own) {
            return own;
        }
        if (deviceId === resolveFirstYeastDeviceId()) {
            return racks.get(LEGACY_SHARED_RACK_DEVICE_ID);
        }
        return undefined;
    }

    function buildViewState(rack: RackCrdtState | undefined): YeastState {
        const local = getLocalState();
        const state: YeastState = {
            processors: rack ? decodeProcessors(rack) : [],
            uiLevel: local?.uiLevel ?? 1,
        };
        if (local?.runtimeStatus) {
            state.runtimeStatus = local.runtimeStatus;
        }
        if (local?.runtimeError) {
            state.runtimeError = local.runtimeError;
        }
        return state;
    }

    // Device the view last projected (`undefined` = never). A decode keeps it inside a store batch, where the deferred
    // notification will call `setActiveDevice` and moving early lays the old device's pending value over the new rack;
    // outside one the view follows the active device live, and a preview, whose writes never notify, must follow it too.
    // Returning to a device after another view is a new activation.
    let projectedView: { readonly deviceId: string | null } | undefined;

    function rememberProjectedDevice(deviceId: string | null): boolean {
        if (projectedView !== undefined && projectedView.deviceId === deviceId) {
            return false;
        }
        projectedView = { deviceId };
        return true;
    }

    function projectionForDecode(): string | null {
        if (projectedView === undefined || !isActiveDeviceChangeDeferred()) {
            rememberProjectedDevice(getActiveDeviceId());
        }
        return authoringDeviceId();
    }

    /** Parse a slot value into per-device rack states, parking any legacy single rack. */
    function parseSlot(value: unknown): Map<string, RackCrdtState> {
        assertSupportedSlotSchema(value);
        const racks = new Map<string, RackCrdtState>();
        if (isSlotCrdtState(value)) {
            for (const [deviceId, rack] of Object.entries(value.racks)) {
                if (!isRecord(rack)) {
                    continue;
                }
                assertSupportedRackSchema(rack);
                racks.set(deviceId, isRackCrdtState(rack) ? rack : legacySlotToRack(rack));
            }
            return racks;
        }
        if (isRecord(value) && (isRecord(value.processors) || Array.isArray(value.processors))) {
            racks.set(LEGACY_SHARED_RACK_DEVICE_ID, legacySlotToRack(value));
        }
        return racks;
    }

    /**
     * Deterministically reconcile concurrent whole-slot values: each device's
     * rack merges independently with the per-rack entity merge (a legacy
     * concurrent slot merges as the parked rack, so the first device still
     * adopts it after the conflict resolves).
     */
    function reconcileSlotConflicts(values: readonly unknown[]): YeastSlotCrdtState {
        return reconcileYeastSlotConflicts(values, {
            parseSlot,
            legacyDeviceId: LEGACY_SHARED_RACK_DEVICE_ID,
            resolveFirstDeviceId: resolveFirstYeastDeviceId,
            slotSchemaVersion: YEAST_SLOT_SCHEMA_VERSION,
            rackSchemaVersion: YEAST_RACK_SCHEMA_VERSION,
        });
    }

    function resolveDocSlot(doc: MutableRecord, key: string): YeastSlotCrdtState | null {
        const inspection = inspectRawYeastSlot(doc, key, YEAST_SLOT_SCHEMA_VERSION, isSlotCrdtState);
        if (inspection && (inspection.hasTopLevelConflict || inspection.conflictedRackDeviceIds.length > 0)) {
            return reconcileSlotConflicts(inspection.values);
        }
        return isSlotCrdtState(doc[key]) ? null : reconciledSlotState;
    }

    /**
     * The racks a write into `doc[key]` would find: the reconciled slot when a conflict collapsed one,
     * else the document's own slot, resolved to a device the way `mutateRackSlot` adopts a parked rack.
     */
    function hydratedProcessorsFromDoc(doc: MutableRecord, key: string, deviceId: string): YeastProcessorInfo[] {
        const rack = resolveRackFor(deviceId, parseSlot(resolveDocSlot(doc, key) ?? doc[key]));
        return rack ? decodeProcessors(rack) : [];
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
    function mutateRackSlot({
        doc,
        key,
        deviceId,
        processors,
    }: {
        doc: MutableRecord;
        key: string;
        deviceId: string;
        processors: readonly YeastProcessorInfo[];
    }): void {
        const current = doc[key];
        assertSupportedSlotSchema(current);

        const {
            slot,
            isMutableInPlace,
            settledRacks,
            resolvedDeviceInPlace,
            adoptedParkedRack: settledParked,
        } = resolveYeastSlotForWrite({
            doc,
            key,
            current,
            reconciledSlotState,
            deviceId,
            firstDeviceId: resolveFirstYeastDeviceId(),
            slotSchemaVersion: YEAST_SLOT_SCHEMA_VERSION,
            legacyDeviceId: LEGACY_SHARED_RACK_DEVICE_ID,
            isSlotState: isSlotCrdtState,
            reconcile: reconcileSlotConflicts,
            legacySlotToRack,
            syncTargetRack: (target) => syncProcessorEntities(target, desiredProcessors(processors)),
        });
        reconciledSlotState = null;
        let adoptedParkedRack = settledParked;

        // An Automerge draft clones a value AT ASSIGNMENT TIME. A rack that
        // already lives in the draft is read back as the draft's own object,
        // so syncing entities through it mutates document state; a rack built
        // locally must instead be completed BEFORE it is attached — mutating
        // it afterwards would write nothing to the document.
        if (!resolvedDeviceInPlace) {
            const existingRack = isRackCrdtState(slot.racks[deviceId]) ? slot.racks[deviceId] : undefined;
            if (existingRack) {
                if (!isRecord(existingRack.processors)) {
                    existingRack.processors = {};
                }
                // Backfills `order` onto every entity, including one that never
                // had it, the first time it is locally mutated — no rack schema
                // bump needed, `order` is additive and every read path tolerates
                // its absence.
                syncProcessorEntities(existingRack.processors, desiredProcessors(processors));
            } else {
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
                    adoptedParkedRack = true;
                } else {
                    const fresh: RackCrdtState = { schemaVersion: YEAST_RACK_SCHEMA_VERSION, processors: {} };
                    syncProcessorEntities(fresh.processors, desiredProcessors(processors));
                    slot.racks[deviceId] = fresh;
                }
            }
        }
        if (!isMutableInPlace) {
            doc[key] = slot;
        }
        // Refresh the decode mirror from what this write just authored: the
        // slot's own projection does NOT re-run after a local-store write
        // (audit CC-1), so `fromCrdt` will not fire again until the next
        // document-origin change — without this, `readRack` and the next
        // `setActiveDevice` projection would serve the rack as of the last
        // hydrate, dropping every edit since. Other devices' racks cannot
        // have changed under this write (it touches only the active key), so
        // keeping their mirror entries is exact.
        if (settledRacks) {
            decodedRacks = new Map(Object.entries(settledRacks.racks).map(([id, rack]) => [id, structuredClone(rack)]));
        } else {
            decodedRacks = new Map(decodedRacks);
        }
        decodedRacks.set(deviceId, encodeRack(processors));
        if (adoptedParkedRack) {
            decodedRacks.delete(LEGACY_SHARED_RACK_DEVICE_ID);
        }
    }

    /**
     * Drop `deviceIds`' racks from the slot. A legacy single-rack slot keys no rack by device, so it
     * has nothing to retire; a v2 slot is mutated in place so every surviving rack keeps its causal
     * identity, and a conflict-collapsed slot is written back as the settled value the same way a
     * rack write settles it.
     */
    function removeRackSlot({
        doc,
        key,
        deviceIds,
    }: {
        doc: MutableRecord;
        key: string;
        deviceIds: readonly string[];
    }): void {
        const current = doc[key];
        assertSupportedSlotSchema(current);
        const reconciled = resolveDocSlot(doc, key);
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
        reconciledSlotState = null;
        decodedRacks = new Map(decodedRacks);
        for (const deviceId of deviceIds) {
            decodedRacks.delete(deviceId);
        }
    }

    // The slot stays a literal: the projection-completeness guard finds CRDT root slots by scanning
    // for literal keys, and it must equal `YEAST_SLOT_KEY`.
    const rawStorage = createAutomergeStorage<YeastState, readonly RackWriteIntent[]>('root', 'yeast', {
        // All three are replaced, never mutated, so a captured snapshot stays valid.
        decoderState: {
            capture: () => ({ decodedRacks, reconciledSlotState, projectedView }),
            restore: (state: YeastDecoderState) => {
                decodedRacks = state.decodedRacks;
                reconciledSlotState = state.reconciledSlotState;
                projectedView = state.projectedView;
            },
        },
        fromCrdt: (value) => {
            decodedRacks = parseSlot(value);
            reconciledSlotState = null;
            return buildViewState(resolveRackFor(projectionForDecode()));
        },
        // Re-decode the committed slot so an aborted write cannot leave its device-scoped mirror projection stale.
        reprojectCommittedOnAbort: true,
        // Audit CC-2 — projection default for a document without this slot, so
        // hydrate never writes the previous project's cache back into truth.
        hydrateMissing: () => {
            decodedRacks = new Map();
            reconciledSlotState = null;
            projectionForDecode();
            return buildViewState(undefined);
        },
        resolveCrdtConflicts: (values) => {
            const merged = reconcileSlotConflicts(values);
            decodedRacks = new Map(Object.entries(merged.racks));
            reconciledSlotState = merged;
            return buildViewState(resolveRackFor(projectionForDecode()));
        },
        readRawCrdtValues: (document, slotKey) =>
            inspectRawYeastSlot(document, slotKey, YEAST_SLOT_SCHEMA_VERSION, isSlotCrdtState)?.values,
        // Every write records the device it is for AND its own rack when it is authored, so the commit
        // reads neither which device is projected by then nor the pending value: a device switch inside
        // the open transaction replaces that value with another device's rack (`setProjected`), and a
        // copied rack lands under the copy's id whatever is selected. `beforeValue` and `nextValue` are
        // the view's racks — the view reflects the authoring device — so they are this write's base and
        // its processors.
        writeMetadata: {
            captureMode: 'values',
            capture: ({ beforeValue, nextValue, operation }) => {
                if (operation === 'clear') {
                    return null;
                }
                if (racksRemovalInProgress !== null) {
                    return [{ kind: 'remove', sequence: nextWriteSequence(), deviceIds: racksRemovalInProgress }];
                }
                if (deviceRackWriteInProgress) {
                    return [deviceRackWriteInProgress];
                }
                const processors = nextValue?.processors ?? [];
                const baseProcessors = beforeValue?.processors ?? [];
                // A set that leaves the rack as it was (a runtime-status or UI-level publish) changes no
                // device's rack. Recording it would let the commit create a rack key, or adopt a parked
                // legacy rack, under whichever device the view reflects, inside an unrelated edit. An empty
                // journal is still a recorded intent, so the write keeps its own commit and never falls
                // back to the pending value.
                if (valuesEqual(processors, baseProcessors)) {
                    return [];
                }
                return [
                    {
                        kind: 'active',
                        sequence: nextWriteSequence(),
                        deviceId: authoringDeviceId(),
                        processors,
                        baseProcessors,
                    },
                ];
            },
            reduce: ({ current, captured }) => (current === null ? captured : [...current, ...captured]),
        },
        mutateCrdtWithMetadata: ({ doc, key, value, metadata }) => {
            if (value === null) {
                delete doc[key];
                return;
            }
            // A value with no recorded intent is a write nothing authored through `set` (no capture ran):
            // it belongs to the device the view reflects and writes the pending value.
            // Its base is the rack the document holds, so the rebase below writes it verbatim.
            const unrecordedDeviceId = authoringDeviceId();
            const authored: readonly RackWriteIntent[] = metadata ?? [
                {
                    kind: 'active',
                    sequence: nextWriteSequence(),
                    deviceId: unrecordedDeviceId,
                    processors: value.processors,
                    baseProcessors:
                        unrecordedDeviceId === null ? [] : hydratedProcessorsFromDoc(doc, key, unrecordedDeviceId),
                },
            ];
            // A write is a delta over the rack the document holds now, so owners that wrote the same
            // rack concurrently, or a peer's merged edit, survive the commit.
            const intents = rebaseRackWriteIntents(authored, (deviceId) =>
                hydratedProcessorsFromDoc(doc, key, deviceId)
            );
            applyRackWriteIntents(
                intents,
                (deviceId, processors) => {
                    mutateRackSlot({ doc, key, deviceId, processors });
                },
                (deviceIds) => {
                    removeRackSlot({ doc, key, deviceIds });
                }
            );
        },
        pendingView: {
            project: (groups) => projectRackView(authoringDeviceId(), groups),
        },
        rebasePending: rebasePendingYeastState,
    });

    let syncingPreviewDevice = false;

    function syncPreviewActiveDevice(): void {
        if (syncingPreviewDevice || !rawStorage.isIsolated?.() || isActiveDeviceChangeDeferred()) {
            return;
        }
        syncingPreviewDevice = true;
        try {
            // Decode the preview's own document slot before comparing or projecting.
            rawStorage.get();
            const activeDeviceId = getActiveDeviceId();
            if (!rememberProjectedDevice(activeDeviceId)) {
                return;
            }
            rawStorage.setProjected?.(buildStoredViewState(activeDeviceId));
        } finally {
            syncingPreviewDevice = false;
        }
    }

    const storage: StorageAdapter<YeastState> = {
        ...rawStorage,
        get: () => {
            syncPreviewActiveDevice();
            return rawStorage.get();
        },
        set: (value) => {
            syncPreviewActiveDevice();
            rawStorage.set(value);
        },
        clear: () => {
            syncPreviewActiveDevice();
            rawStorage.clear();
        },
    };

    /**
     * A device's rack as the view reads it now: the decoded rack with the caller's pending journal
     * replayed over it. The decoded mirror alone would lag every edit since the last hydrate (audit
     * CC-1 skips this slot's projection on local writes).
     */
    function readCurrentRack(deviceId: string): YeastState {
        syncPreviewActiveDevice();
        // A preview keeps its own journal and value; outside one the journal projection is the
        // owner-scoped rack, so a transaction never reads another open owner's uncommitted edit
        // through the shared store value.
        if (rawStorage.isIsolated?.() && deviceId === authoringDeviceId()) {
            return getLocalState() ?? buildViewState(resolveRackFor(deviceId));
        }
        return buildStoredViewState(deviceId);
    }

    /**
     * The pending rack writes the caller may see, oldest first. A write reaches `decodedRacks` only at
     * commit, and a rollback drops it from its journal. Inside a scoped transaction these are that
     * transaction's writes and the unscoped write's, so every rack it projects — viewed or not — excludes
     * another open transaction's uncommitted edit; outside every transaction (a selection change during an
     * action's `await`) they are every owner's, which also survives a later write that journals nothing
     * becoming the visible one.
     */
    function pendingRackWrites(groups = rawStorage.readPendingWriteMetadata()): readonly RackWriteIntent[] {
        // The storage orders journals by each owner's latest revision, so one owner's older write can sort
        // after another's newer one; the authoring sequence restores the order the writes happened in.
        return groups.flat().toSorted((left, right) => left.sequence - right.sequence);
    }

    /**
     * A device's rack as stored, with every pending write that addresses it replayed over the
     * decoded rack in authoring order. The newest write is only a view of the last set: its base
     * already contains earlier journal edits, so replaying it alone would treat that base as the
     * authority and drop them.
     */
    function projectRackView(deviceId: string | null, journals: readonly (readonly RackWriteIntent[])[]): YeastState {
        const baseline = resolveRackFor(deviceId);
        if (deviceId === null) {
            return buildViewState(baseline);
        }
        const authored = pendingRackWrites(journals).filter(
            (intent) => intent.kind !== 'remove' && intent.deviceId === deviceId
        );
        const intents = rebaseRackWriteIntents(authored, () => decodeProcessors(baseline));
        const processors = lastDeviceRackWrite(intents, deviceId);
        const view = buildViewState(processors ? encodeRack(processors) : baseline);
        const local = getLocalState();
        return local && valuesEqual(local, view) ? local : view;
    }

    /** A device's rack as stored, with its still-pending writes laid over the decoded rack. */
    function buildStoredViewState(deviceId: string | null): YeastState {
        return projectRackView(deviceId, rawStorage.readPendingWriteMetadata());
    }

    return {
        storage,
        flushPendingRackWrite: () => {
            rawStorage.flushPendingUnscopedWrite();
        },
        setActiveDevice: (deviceId) => {
            if (rawStorage.isIsolated?.()) {
                rawStorage.get();
            }
            // No-op unless the resolved device changed: this fires on every
            // track-store notification, and re-projecting an unchanged device
            // would overwrite a still-pending rack edit with the (older)
            // decoded rack — the storage layer's `setProjected` replaces the
            // visible pending's value (its sanitizer contract), silently
            // reverting the edit.
            if (!rememberProjectedDevice(deviceId)) {
                return;
            }
            // `setProjected` replaces the visible value without authoring a
            // write and notifies the store's subscribers when it changed.
            // The view moves to the device's rack as it stands with its pending writes, so a later `set`
            // is authored against the rack the musician sees rather than the older committed one.
            rawStorage.setProjected?.(buildStoredViewState(deviceId), { retireDeferredBaseline: true });
        },
        viewedDeviceId: () => {
            syncPreviewActiveDevice();
            return authoringDeviceId();
        },
        readRack: readCurrentRack,
        withRackWrittenForDevice: (deviceId, processors, write) => {
            deviceRackWriteInProgress = {
                kind: 'device',
                sequence: nextWriteSequence(),
                deviceId,
                processors,
                baseProcessors: readCurrentRack(deviceId).processors,
            };
            try {
                write();
            } finally {
                deviceRackWriteInProgress = null;
            }
        },
        withRacksRemoved: (deviceIds, write) => {
            racksRemovalInProgress = deviceIds;
            try {
                write();
            } finally {
                racksRemovalInProgress = null;
            }
        },
        listRackDeviceIds: () => {
            // The same journals the rack projection reads, so a device whose only rack is a pending
            // write is listed from outside its owner's scope too, and inside a transaction only its own.
            const writtenIds = writtenRackDeviceIds(pendingRackWrites());
            const firstDeviceId = resolveFirstYeastDeviceId();
            // A write to the first device, which holds no rack of its own, adopts the parked legacy rack
            // when it commits, so that rack is the device's and is not listed beside it.
            const writeAdoptsParkedRack =
                firstDeviceId !== null && writtenIds.includes(firstDeviceId) && !decodedRacks.has(firstDeviceId);
            const adoptedParkedRackId = writeAdoptsParkedRack ? LEGACY_SHARED_RACK_DEVICE_ID : null;
            const storedIds = new Set(decodedRacks.keys());
            if (adoptedParkedRackId !== null) {
                storedIds.delete(adoptedParkedRackId);
            }
            return [...new Set([...storedIds, ...writtenIds])];
        },
    };
}
