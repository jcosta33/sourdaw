import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { type ExpectedClipPlacement } from './expectedClipPlacementsMatch';

type RestoreClipMovesAction = Extract<AppAction, { type: 'restoreClipMoves' }>;
type RestoreClipMovesPayload = RestoreClipMovesAction['payload'];
type MovedClip = RestoreClipMovesPayload['movedClips'][number];
type NeighborShift = RestoreClipMovesPayload['neighborShifts'][number];

export type MirroredRestoreClipMovesPayload = {
    readonly movedClips: readonly MovedClip[];
    readonly neighborShifts: readonly NeighborShift[];
    readonly expectedPlacements: readonly ExpectedClipPlacement[];
};

type MirrorableRestoreClipMovesPayload = RestoreClipMovesPayload & {
    expectedPlacements: readonly ExpectedClipPlacement[];
};

type RestoreClipMovesIndexes = {
    readonly placementsById: ReadonlyMap<string, ExpectedClipPlacement>;
    readonly movedById: ReadonlyMap<string, MovedClip>;
    readonly neighborById: ReadonlyMap<string, NeighborShift>;
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isNonNegativeFiniteBeat(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isForwardBeatSpan(startBeat: unknown, endBeat: unknown): boolean {
    if (!isNonNegativeFiniteBeat(startBeat) || typeof endBeat !== 'number' || !Number.isFinite(endBeat)) {
        return false;
    }
    return endBeat > startBeat;
}

function isMovedClip(value: unknown): value is MovedClip {
    return (
        isRecord(value) &&
        Object.keys(value).length === 3 &&
        isNonEmptyString(value.clipId) &&
        isNonEmptyString(value.trackId) &&
        isNonNegativeFiniteBeat(value.startBeat)
    );
}

function isNeighborShift(value: unknown): value is NeighborShift {
    return (
        isRecord(value) &&
        Object.keys(value).length === 3 &&
        isNonEmptyString(value.clipId) &&
        isForwardBeatSpan(value.origStartBeat, value.origEndBeat)
    );
}

function isExpectedPlacement(value: unknown): value is ExpectedClipPlacement {
    return (
        isRecord(value) &&
        Object.keys(value).length === 4 &&
        isNonEmptyString(value.clipId) &&
        isNonEmptyString(value.trackId) &&
        isForwardBeatSpan(value.startBeat, value.endBeat)
    );
}

function isMirrorableRestoreClipMovesPayload(
    payload: RestoreClipMovesPayload
): payload is MirrorableRestoreClipMovesPayload {
    return (
        Array.isArray(payload.movedClips) &&
        Array.isArray(payload.neighborShifts) &&
        Array.isArray(payload.expectedPlacements) &&
        payload.movedClips.every(isMovedClip) &&
        payload.neighborShifts.every(isNeighborShift) &&
        payload.expectedPlacements.every(isExpectedPlacement)
    );
}

function indexByClipId<ClipEntry extends { readonly clipId: string }>(
    items: readonly ClipEntry[]
): Map<string, ClipEntry> | null {
    const byClipId = new Map<string, ClipEntry>();
    for (const item of items) {
        if (byClipId.has(item.clipId)) {
            return null;
        }
        byClipId.set(item.clipId, item);
    }
    return byClipId;
}

function placementsCoverEveryTarget(indexes: RestoreClipMovesIndexes): boolean {
    for (const clipId of indexes.movedById.keys()) {
        if (!indexes.placementsById.has(clipId)) {
            return false;
        }
    }
    for (const clipId of indexes.neighborById.keys()) {
        if (indexes.movedById.has(clipId) || !indexes.placementsById.has(clipId)) {
            return false;
        }
    }
    return indexes.placementsById.size === indexes.movedById.size + indexes.neighborById.size;
}

function indexMirrorablePayload(payload: MirrorableRestoreClipMovesPayload): RestoreClipMovesIndexes | null {
    const placementsById = indexByClipId(payload.expectedPlacements);
    const movedById = indexByClipId(payload.movedClips);
    const neighborById = indexByClipId(payload.neighborShifts);
    if (!placementsById || !movedById || !neighborById) {
        return null;
    }
    const indexes = { placementsById, movedById, neighborById };
    return placementsCoverEveryTarget(indexes) ? indexes : null;
}

function mirrorMovedPlacement(placement: ExpectedClipPlacement, moved: MovedClip): ExpectedClipPlacement | null {
    const endBeat = moved.startBeat + (placement.endBeat - placement.startBeat);
    if (!isForwardBeatSpan(moved.startBeat, endBeat)) {
        return null;
    }
    return { clipId: placement.clipId, trackId: moved.trackId, startBeat: moved.startBeat, endBeat };
}

function buildExpectedPlacements(
    payload: MirrorableRestoreClipMovesPayload,
    indexes: RestoreClipMovesIndexes
): ExpectedClipPlacement[] | null {
    const expectedPlacements: ExpectedClipPlacement[] = [];
    for (const placement of payload.expectedPlacements) {
        const moved = indexes.movedById.get(placement.clipId);
        if (moved) {
            const mirrored = mirrorMovedPlacement(placement, moved);
            if (!mirrored) {
                return null;
            }
            expectedPlacements.push(mirrored);
            continue;
        }
        const neighbor = indexes.neighborById.get(placement.clipId);
        if (!neighbor) {
            return null;
        }
        expectedPlacements.push({
            clipId: placement.clipId,
            trackId: placement.trackId,
            startBeat: neighbor.origStartBeat,
            endBeat: neighbor.origEndBeat,
        });
    }
    return expectedPlacements;
}

function buildMovedClips(
    payload: MirrorableRestoreClipMovesPayload,
    indexes: RestoreClipMovesIndexes
): MovedClip[] | null {
    const movedClips: MovedClip[] = [];
    for (const moved of payload.movedClips) {
        const placement = indexes.placementsById.get(moved.clipId);
        if (!placement) {
            return null;
        }
        movedClips.push({ clipId: moved.clipId, trackId: placement.trackId, startBeat: placement.startBeat });
    }
    return movedClips;
}

function buildNeighborShifts(
    payload: MirrorableRestoreClipMovesPayload,
    indexes: RestoreClipMovesIndexes
): NeighborShift[] | null {
    const neighborShifts: NeighborShift[] = [];
    for (const neighbor of payload.neighborShifts) {
        const placement = indexes.placementsById.get(neighbor.clipId);
        if (!placement) {
            return null;
        }
        neighborShifts.push({
            clipId: neighbor.clipId,
            origStartBeat: placement.startBeat,
            origEndBeat: placement.endBeat,
        });
    }
    return neighborShifts;
}

/**
 * Swaps a `restoreClipMoves` payload's expected and replacement halves, so the
 * undo of a `moveClips` gesture becomes a guarded redo naming the same targets.
 * The forward gesture preserves each moved clip's duration, which is how the
 * pre-gesture endBeat is recovered from the captured post-gesture placement.
 */
export function mirrorRestoreClipMovesPayload(
    payload: RestoreClipMovesPayload
): MirroredRestoreClipMovesPayload | null {
    if (!isMirrorableRestoreClipMovesPayload(payload)) {
        return null;
    }
    const indexes = indexMirrorablePayload(payload);
    if (!indexes) {
        return null;
    }
    const expectedPlacements = buildExpectedPlacements(payload, indexes);
    if (!expectedPlacements) {
        return null;
    }
    const movedClips = buildMovedClips(payload, indexes);
    if (!movedClips) {
        return null;
    }
    const neighborShifts = buildNeighborShifts(payload, indexes);
    if (!neighborShifts) {
        return null;
    }
    return { movedClips, neighborShifts, expectedPlacements };
}
