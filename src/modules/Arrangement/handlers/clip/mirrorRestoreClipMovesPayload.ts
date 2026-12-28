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

/**
 * Swaps a `restoreClipMoves` payload's expected and replacement halves, so the
 * undo of a `moveClips` gesture becomes a guarded redo naming the same targets.
 * The forward gesture preserves each moved clip's duration, which is how the
 * pre-gesture endBeat is recovered from the captured post-gesture placement.
 */
export function mirrorRestoreClipMovesPayload(
    payload: RestoreClipMovesPayload
): MirroredRestoreClipMovesPayload | null {
    if (
        !Array.isArray(payload.movedClips) ||
        !Array.isArray(payload.neighborShifts) ||
        !Array.isArray(payload.expectedPlacements) ||
        !payload.movedClips.every(isMovedClip) ||
        !payload.neighborShifts.every(isNeighborShift) ||
        !payload.expectedPlacements.every(isExpectedPlacement)
    ) {
        return null;
    }

    const placementsById = new Map<string, ExpectedClipPlacement>();
    for (const placement of payload.expectedPlacements) {
        if (placementsById.has(placement.clipId)) {
            return null;
        }
        placementsById.set(placement.clipId, placement);
    }

    const movedById = new Map<string, MovedClip>();
    for (const moved of payload.movedClips) {
        if (movedById.has(moved.clipId) || !placementsById.has(moved.clipId)) {
            return null;
        }
        movedById.set(moved.clipId, moved);
    }

    const neighborById = new Map<string, NeighborShift>();
    for (const neighbor of payload.neighborShifts) {
        if (
            neighborById.has(neighbor.clipId) ||
            movedById.has(neighbor.clipId) ||
            !placementsById.has(neighbor.clipId)
        ) {
            return null;
        }
        neighborById.set(neighbor.clipId, neighbor);
    }
    if (placementsById.size !== movedById.size + neighborById.size) {
        return null;
    }

    const expectedPlacements: ExpectedClipPlacement[] = [];
    for (const placement of payload.expectedPlacements) {
        const moved = movedById.get(placement.clipId);
        if (moved) {
            const endBeat = moved.startBeat + (placement.endBeat - placement.startBeat);
            if (!isForwardBeatSpan(moved.startBeat, endBeat)) {
                return null;
            }
            expectedPlacements.push({
                clipId: placement.clipId,
                trackId: moved.trackId,
                startBeat: moved.startBeat,
                endBeat,
            });
            continue;
        }
        const neighbor = neighborById.get(placement.clipId);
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

    const movedClips: MovedClip[] = [];
    for (const moved of payload.movedClips) {
        const placement = placementsById.get(moved.clipId);
        if (!placement) {
            return null;
        }
        movedClips.push({
            clipId: moved.clipId,
            trackId: placement.trackId,
            startBeat: placement.startBeat,
        });
    }

    const neighborShifts: NeighborShift[] = [];
    for (const neighbor of payload.neighborShifts) {
        const placement = placementsById.get(neighbor.clipId);
        if (!placement) {
            return null;
        }
        neighborShifts.push({
            clipId: neighbor.clipId,
            origStartBeat: placement.startBeat,
            origEndBeat: placement.endBeat,
        });
    }

    return { movedClips, neighborShifts, expectedPlacements };
}
