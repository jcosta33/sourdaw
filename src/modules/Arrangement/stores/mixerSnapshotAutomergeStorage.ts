import { getConflicts } from '@automerge/automerge';

import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';

import { sanitizeMixerSnapshotState, type MixerSnapshotState } from '../models/MixerSnapshotState';
import { type MixerSnapshot } from '../models/MixerSnapshotTypes';

type RecordValue = Record<string, unknown>;
type Entity = { deleted: boolean; value: MixerSnapshot };
type SnapshotDocument = { schemaVersion: 1; snapshots: Record<string, Entity> };

function isRecord(value: unknown): value is RecordValue {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSnapshotDocument(value: unknown): value is SnapshotDocument {
    return isRecord(value) && value.schemaVersion === 1 && isRecord(value.snapshots);
}

// Automerge reserves `__proto__` as a map key; JSON string encoding is reversible for every ID.
function entityKey(id: string): string {
    return JSON.stringify(id);
}

function isCanonicalDocument(value: unknown): boolean {
    if (!isSnapshotDocument(value) || Object.keys(value).length !== 2) {
        return false;
    }
    return Object.entries(value.snapshots).every(([id, entity]) => {
        if (!isRecord(entity) || Object.keys(entity).length !== 2 || typeof entity.deleted !== 'boolean') {
            return false;
        }
        const decoded = sanitizeMixerSnapshotState({ snapshots: [entity.value] }).snapshots[0];
        return (
            decoded !== undefined &&
            entityKey(decoded.id) === id &&
            canonicalJson(decoded) === canonicalJson(entity.value)
        );
    });
}

function assertSupported(value: unknown): void {
    if (isRecord(value) && Object.hasOwn(value, 'schemaVersion') && value.schemaVersion !== 1) {
        throw new Error(`Unsupported mixer snapshot CRDT schema version: ${String(value.schemaVersion)}`);
    }
}

function encode(state: MixerSnapshotState): SnapshotDocument {
    return {
        schemaVersion: 1,
        snapshots: Object.fromEntries(
            state.snapshots.map((snapshot) => [
                entityKey(snapshot.id),
                { deleted: false, value: structuredClone(snapshot) },
            ])
        ),
    };
}

function compare(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

function decode(value: unknown): MixerSnapshotState {
    assertSupported(value);
    if (!isSnapshotDocument(value)) {
        return sanitizeMixerSnapshotState(value);
    }
    const snapshots: unknown[] = [];
    for (const [id, entity] of Object.entries(value.snapshots)) {
        if (
            isRecord(entity) &&
            entity.deleted === false &&
            isRecord(entity.value) &&
            typeof entity.value.id === 'string' &&
            entityKey(entity.value.id) === id
        ) {
            snapshots.push(entity.value);
        }
    }
    return sortState(sanitizeMixerSnapshotState({ snapshots }));
}

function sortState(state: MixerSnapshotState): MixerSnapshotState {
    return {
        snapshots: [...state.snapshots].sort((left, right) => {
            const timeOrder = left.createdAt - right.createdAt;
            if (timeOrder !== 0) {
                return timeOrder;
            }
            return compare(left.id, right.id);
        }),
    };
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, nested: unknown) => {
        if (!isRecord(nested)) {
            return nested;
        }
        return Object.fromEntries(Object.entries(nested).sort(([left], [right]) => compare(left, right)));
    });
}

function assertLossless(value: unknown): void {
    assertSupported(value);
    if (isCanonicalDocument(value)) {
        return;
    }
    if (canonicalJson(value) === canonicalJson(sanitizeMixerSnapshotState(value))) {
        return;
    }
    throw new Error('Invalid mixer snapshot CRDT conflict or data; refusing to discard project data');
}

function reconcile(values: readonly unknown[]): SnapshotDocument {
    const entities = new Map<string, Entity>();
    for (const raw of values) {
        assertLossless(raw);
        const source = isSnapshotDocument(raw) ? raw : encode(sanitizeMixerSnapshotState(raw));
        for (const [id, incoming] of Object.entries(source.snapshots)) {
            const existing = entities.get(id);
            if (existing?.deleted === true) {
                continue;
            }
            if (
                !existing ||
                incoming.deleted === true ||
                compare(canonicalJson(incoming.value), canonicalJson(existing.value)) > 0
            ) {
                entities.set(id, structuredClone(incoming));
            }
        }
    }
    return { schemaVersion: 1, snapshots: Object.fromEntries(entities) };
}

function sync(current: Record<string, Entity>, state: MixerSnapshotState): void {
    const desired = new Map(state.snapshots.map((snapshot) => [entityKey(snapshot.id), snapshot]));
    for (const [id, entity] of Object.entries(current)) {
        if (!desired.has(id) && isRecord(entity) && entity.deleted !== true) {
            entity.deleted = true;
        }
    }
    for (const [id, snapshot] of desired) {
        const entity = Object.hasOwn(current, id) ? current[id] : undefined;
        if (!isRecord(entity) || !isRecord(entity.value)) {
            current[id] = { deleted: false, value: structuredClone(snapshot) };
            continue;
        }
        if (entity.deleted !== false) {
            entity.deleted = false;
        }
        for (const key of ['id', 'name', 'createdAt', 'channels'] as const) {
            if (JSON.stringify(entity.value[key]) !== JSON.stringify(snapshot[key])) {
                Object.assign(entity.value, { [key]: structuredClone(snapshot[key]) });
            }
        }
    }
}

function rebasePending({
    baseValue,
    pendingValue,
    hydratedValue,
}: {
    baseValue: MixerSnapshotState | null;
    pendingValue: MixerSnapshotState | null;
    hydratedValue: MixerSnapshotState;
}): MixerSnapshotState | null {
    if (!pendingValue) {
        return null;
    }
    const base = new Map(sanitizeMixerSnapshotState(baseValue).snapshots.map((snapshot) => [snapshot.id, snapshot]));
    const pending = new Map(
        sanitizeMixerSnapshotState(pendingValue).snapshots.map((snapshot) => [snapshot.id, snapshot])
    );
    const merged = new Map(
        sanitizeMixerSnapshotState(hydratedValue).snapshots.map((snapshot) => [snapshot.id, snapshot])
    );
    for (const id of new Set([...base.keys(), ...pending.keys()])) {
        const before = base.get(id);
        const after = pending.get(id);
        if (JSON.stringify(before) === JSON.stringify(after)) {
            continue;
        }
        if (after && before && !merged.has(id)) {
            continue;
        }
        if (after) {
            merged.set(id, after);
        } else {
            merged.delete(id);
        }
    }
    return sortState({ snapshots: [...merged.values()] });
}

export function createMixerSnapshotAutomergeStorage() {
    let conflict: SnapshotDocument | null = null;
    return createAutomergeStorage<MixerSnapshotState>('root', 'mixerSnapshots', {
        decoderState: {
            capture: () => conflict,
            restore: (state: SnapshotDocument | null) => {
                conflict = state;
            },
        },
        fromCrdt: (value) => {
            conflict = null;
            return decode(value);
        },
        hydrateMissing: () => {
            conflict = null;
            return { snapshots: [] };
        },
        ownsCrdtEncoding: isCanonicalDocument,
        validateBeforeMutation: ({ doc, key }) => {
            const conflicts = getConflicts(doc, key);
            if (conflicts) {
                for (const raw of Object.values(conflicts)) {
                    assertLossless(raw);
                }
            } else if (Object.hasOwn(doc, key)) {
                assertLossless(doc[key]);
            }
        },
        resolveCrdtConflicts: (values) => {
            conflict = reconcile(values);
            return decode(conflict);
        },
        mutateCrdt: ({ doc, key, value }) => {
            const desired = sanitizeMixerSnapshotState(value);
            if (conflict) {
                const merged = structuredClone(conflict);
                sync(merged.snapshots, desired);
                doc[key] = merged;
                conflict = null;
                return;
            }
            const current = doc[key];
            assertSupported(current);
            if (!isSnapshotDocument(current)) {
                const migrated = encode(sanitizeMixerSnapshotState(current));
                sync(migrated.snapshots, desired);
                doc[key] = migrated;
                return;
            }
            sync(current.snapshots, desired);
        },
        rebasePending,
    });
}
