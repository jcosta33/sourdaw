import { type BacteriaSnapshot } from './BacteriaPatch';

/**
 * Wire version of the Bacteria XY-morph snapshots chunk. **Never renamed,
 * never reused.** Bump this only when the payload shape changes in a way an
 * older reader would misread; a reader that does not recognise the version
 * treats the chunk as absent rather than guessing at the fields.
 */
export const BACTERIA_SNAPSHOTS_STATE_VERSION = 1;

export type BacteriaSnapshotsStateValue =
    string | number | boolean | null | BacteriaSnapshotsStateValue[] | { [key: string]: BacteriaSnapshotsStateValue };

type BacteriaSnapshotsStateChunk = {
    version: number;
    data: { [key: string]: BacteriaSnapshotsStateValue };
};

const CANONICAL_CORNER_IDS = ['A', 'B', 'C', 'D'] as const;
const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCornerId(value: unknown): value is BacteriaSnapshot['id'] {
    return value === 'A' || value === 'B' || value === 'C' || value === 'D';
}

function copySafeParamValues(paramValues: Record<string, unknown>): Record<string, number> {
    const copy: Record<string, number> = {};
    for (const [key, value] of Object.entries(paramValues)) {
        if (FORBIDDEN_PARAM_KEYS.has(key)) {
            continue;
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            copy[key] = value;
        }
    }
    return copy;
}

/**
 * Encode the morph corners as a plain JSON-safe array for `deviceState.data.snapshots`.
 * Each corner is copied field by field, keeping only finite numeric parameter values
 * and excluding prototype-polluting keys.
 */
export function encodeBacteriaSnapshotsData(snapshots: readonly BacteriaSnapshot[]): BacteriaSnapshotsStateValue[] {
    return snapshots.map((snapshot) => ({
        id: snapshot.id,
        name: snapshot.name,
        paramValues: copySafeParamValues(snapshot.paramValues),
    }));
}

/**
 * Serialise the morph snapshots into a `deviceState` chunk, preserving any
 * sibling keys supplied in `existingData`.
 */
export function toBacteriaSnapshotsState(
    snapshots: readonly BacteriaSnapshot[],
    existingData?: Record<string, BacteriaSnapshotsStateValue>
): BacteriaSnapshotsStateChunk {
    return {
        version: BACTERIA_SNAPSHOTS_STATE_VERSION,
        data: {
            ...existingData,
            snapshots: encodeBacteriaSnapshotsData(snapshots),
        },
    };
}

function paramValuesEqual(a: Record<string, number>, b: Record<string, number>): boolean {
    const keysA = Object.keys(a).filter((key) => !FORBIDDEN_PARAM_KEYS.has(key));
    const keysB = Object.keys(b).filter((key) => !FORBIDDEN_PARAM_KEYS.has(key));
    if (keysA.length !== keysB.length) {
        return false;
    }
    return keysA.every((key) => {
        if (!Object.hasOwn(b, key)) {
            return false;
        }
        const valueA = a[key];
        const valueB = b[key];
        return (
            typeof valueA === 'number' &&
            Number.isFinite(valueA) &&
            typeof valueB === 'number' &&
            Number.isFinite(valueB) &&
            valueA === valueB
        );
    });
}

/**
 * Corner-for-corner equality, ignoring array and key identity.
 * Compares all corners' `id`, `name`, and finite numeric `paramValues` key-for-key.
 */
export function snapshotsEqual(a: readonly BacteriaSnapshot[], b: readonly BacteriaSnapshot[]): boolean {
    if (a.length !== b.length) {
        return false;
    }
    return a.every((cornerA, index) => {
        const cornerB = b[index];
        return (
            cornerB !== undefined &&
            cornerA.id === cornerB.id &&
            cornerA.name === cornerB.name &&
            paramValuesEqual(cornerA.paramValues, cornerB.paramValues)
        );
    });
}

/**
 * Rebuild the canonical four XY-morph corners from a stored `deviceState` chunk.
 *
 * Returns `null` when the chunk is absent, has an unknown version, has a
 * non-array `data.snapshots`, or contains no valid corner entry. Any missing
 * single corner among a partially valid array falls back to its empty canonical
 * corner `{ id, name: id, paramValues: {} }`.
 */
export function fromBacteriaSnapshotsState(chunk: unknown): BacteriaSnapshot[] | null {
    if (!isRecord(chunk) || chunk.version !== BACTERIA_SNAPSHOTS_STATE_VERSION) {
        return null;
    }
    if (!isRecord(chunk.data) || !Array.isArray(chunk.data.snapshots)) {
        return null;
    }

    const corners = new Map<BacteriaSnapshot['id'], BacteriaSnapshot>();
    for (const entry of chunk.data.snapshots) {
        if (
            !isRecord(entry) ||
            !isCornerId(entry.id) ||
            typeof entry.name !== 'string' ||
            !isRecord(entry.paramValues)
        ) {
            continue;
        }
        corners.set(entry.id, {
            id: entry.id,
            name: entry.name,
            paramValues: copySafeParamValues(entry.paramValues),
        });
    }

    if (corners.size === 0) {
        return null;
    }

    return CANONICAL_CORNER_IDS.map((id) => corners.get(id) ?? { id, name: id, paramValues: {} });
}
