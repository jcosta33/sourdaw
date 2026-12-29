import { type YeastProcessorInfo, type YeastState } from '../models/YeastState';

import {
    encodeRack,
    isRecord,
    normalizeProcessors,
    type RackCrdtState,
    YEAST_RACK_SCHEMA_VERSION,
    type YeastProcessorEntity,
} from './yeastRackCodec';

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
export const YEAST_SLOT_SCHEMA_VERSION = 2;
/** The root-document key every Yeast rack is stored under. */
const YEAST_SLOT_KEY = 'yeast';

/**
 * Home for the rack of a legacy single-rack slot until a Yeast device claims
 * it. A v1/pre-v1 slot decodes to this key because decode cannot know device
 * ids; reads and writes adopt it for the FIRST Yeast device (see
 * {@link resolveYeastRackFor}) and a write materializes it under that device's id,
 * so the legacy rack is attached to exactly one instance, never shared.
 */
export const LEGACY_SHARED_RACK_DEVICE_ID = '__legacy_shared_rack__';

/** Empty Yeast rack — the store's seed value and its projection default. */
export const defaultYeastState: YeastState = {
    processors: [],
    uiLevel: 1,
};

export type YeastSlotCrdtState = {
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

export function isRackCrdtState(value: unknown): value is RackCrdtState {
    return isRecord(value) && value.schemaVersion === YEAST_RACK_SCHEMA_VERSION && isRecord(value.processors);
}

/**
 * A v2 slot: `schemaVersion: 2` with a `racks` record. Anything else that
 * carries a `schemaVersion` is refused (see the slot history comment above).
 */
export function isSlotCrdtState(value: unknown): value is YeastSlotCrdtState {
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
 * {@link parseYeastSlot}). A versionless record is pre-v1 and also parks. Anything
 * else is a future format this build cannot interpret; failing loudly beats
 * writing a flattened rack back over it.
 */
function isSupportedLegacySlotVersion(version: unknown): boolean {
    return version === YEAST_SLOT_SCHEMA_VERSION || version === 1;
}

export function assertSupportedSlotSchema(value: unknown): void {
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
export function decodeProcessors(value: unknown): YeastProcessorInfo[] {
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
export function legacySlotToRack(value: unknown): RackCrdtState {
    // Re-encode through the normalizing decoder: entities keep causal
    // identity only for ids that survive validation, and ids the decoder
    // drops were unreadable to every reader anyway.
    return encodeRack(decodeProcessors(value));
}

/** Parse a slot value into per-device rack states, parking any legacy single rack. */
export function parseYeastSlot(value: unknown): Map<string, RackCrdtState> {
    assertSupportedSlotSchema(value);
    const racks = new Map<string, RackCrdtState>();
    if (isSlotCrdtState(value)) {
        for (const [deviceId, rack] of Object.entries(value.racks)) {
            if (!isRecord(rack)) {
                continue;
            }
            assertSupportedRackSchema(rack);
            if (isRackCrdtState(rack)) {
                racks.set(deviceId, rack);
            } else {
                racks.set(deviceId, legacySlotToRack(rack));
            }
        }
        return racks;
    }
    if (isRecord(value) && (isRecord(value.processors) || Array.isArray(value.processors))) {
        racks.set(LEGACY_SHARED_RACK_DEVICE_ID, legacySlotToRack(value));
    }
    return racks;
}

/**
 * MIGRATION RULE (issue #2422): a legacy single-rack slot belongs to the
 * FIRST Yeast device instance. Decode parks it under the reserved legacy
 * key; a device with no rack of its own reads the parked rack only while
 * it is the first instance, and the first write through that device
 * materializes the rack under its id (removing the parked copy), so the
 * legacy rack opens attached to exactly one device — never shared, never
 * silently dropped.
 */
export function resolveYeastRackFor(
    decodedRacks: ReadonlyMap<string, RackCrdtState>,
    deviceId: string | null,
    firstYeastDeviceId: string | null
): RackCrdtState | undefined {
    if (deviceId === null) {
        return undefined;
    }
    const own = decodedRacks.get(deviceId);
    if (own) {
        return own;
    }
    if (deviceId === firstYeastDeviceId) {
        return decodedRacks.get(LEGACY_SHARED_RACK_DEVICE_ID);
    }
    return undefined;
}
