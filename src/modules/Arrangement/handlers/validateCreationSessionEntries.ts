import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import {
    type MirroredRestoreClipMovesPayload,
    mirrorRestoreClipMovesPayload,
} from './clip/mirrorRestoreClipMovesPayload';

function isCompleteGeneratedMidiStateGuard(value: unknown, entityId: string): boolean {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 2 ||
        typeof value.entityJson !== 'string' ||
        typeof value.midiByClipIdJson !== 'string'
    ) {
        return false;
    }
    try {
        const entity: unknown = JSON.parse(value.entityJson);
        const midiByClipId: unknown = JSON.parse(value.midiByClipIdJson);
        return isRecord(entity) && entity.id === entityId && isRecord(midiByClipId);
    } catch {
        return false;
    }
}

export function isAddTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'addTrack' ||
        entry.inverseAction?.type !== 'discardCreatedTrack' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const trackId = entry.action.payload.id;
    // A recorded creation carries the name it was given; replay never names it again.
    return (
        typeof entry.action.payload.name === 'string' &&
        typeof trackId === 'string' &&
        trackId.length > 0 &&
        entry.inverseAction.payload.trackId === trackId &&
        isCompleteGeneratedMidiStateGuard(entry.inverseAction.payload.generatedMidiStateGuard, trackId)
    );
}

export function isAddClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'addClip' ||
        entry.inverseAction?.type !== 'discardDuplicatedClip' ||
        entry.redoAction?.type !== 'addClip'
    ) {
        return false;
    }
    const clipId = entry.inverseAction.payload.clipId;
    if (
        clipId.length === 0 ||
        (entry.action.payload.id !== undefined && entry.action.payload.id !== clipId) ||
        !isCompleteGeneratedMidiStateGuard(entry.inverseAction.payload.generatedMidiStateGuard, clipId)
    ) {
        return false;
    }
    return valuesEqual(entry.redoAction.payload, { ...entry.action.payload, id: clipId });
}

function isNonNegativeBeat(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

function isForwardBeatSpan(startBeat: number, endBeat: number): boolean {
    return (
        Number.isFinite(startBeat) && isNonNegativeBeat(startBeat) && Number.isFinite(endBeat) && endBeat > startBeat
    );
}

function isValidExpectedPlacement(placement: unknown): boolean {
    return (
        isRecord(placement) &&
        Object.keys(placement).length === 4 &&
        typeof placement.clipId === 'string' &&
        placement.clipId.length > 0 &&
        typeof placement.trackId === 'string' &&
        placement.trackId.length > 0 &&
        typeof placement.startBeat === 'number' &&
        typeof placement.endBeat === 'number' &&
        isForwardBeatSpan(placement.startBeat, placement.endBeat)
    );
}

function isValidExpectedPlacements(value: unknown): boolean {
    return Array.isArray(value) && value.every(isValidExpectedPlacement);
}

function drawClipExpectedPlacementsMatch(action: DrawClipActionPayload, inverse: DiscardDrawnClipPayload): boolean {
    if (inverse.expectedPlacements === undefined || !isValidExpectedPlacements(inverse.expectedPlacements)) {
        return false;
    }
    const insertDuration = action.endBeat - action.startBeat;
    const expectedDrawn = {
        clipId: inverse.clipId,
        trackId: action.trackId,
        startBeat: action.startBeat,
        endBeat: action.endBeat,
    };
    const expectedShifted = (inverse.ripplePlan?.shiftedClips ?? []).map((shifted) => ({
        clipId: shifted.clipId,
        trackId: action.trackId,
        startBeat: shifted.origStartBeat + insertDuration,
        endBeat: shifted.origEndBeat + insertDuration,
    }));
    return valuesEqual(inverse.expectedPlacements, [expectedDrawn, ...expectedShifted]);
}

type DrawClipActionPayload = Extract<AppAction, { type: 'drawClip' }>['payload'];
type DiscardDrawnClipPayload = Extract<AppAction, { type: 'discardDrawnClip' }>['payload'];
type RestoreDrawnClipPayload = Extract<AppAction, { type: 'restoreDrawnClip' }>['payload'];

/** Cross-half consistency the argument contracts cannot see: both halves carry
 *  the same clip identity, geometry, and captured ripple plan. */
function drawClipHalvesAgree(
    action: DrawClipActionPayload,
    inverse: DiscardDrawnClipPayload,
    redo: RestoreDrawnClipPayload
): boolean {
    if (action.id !== undefined && action.id !== inverse.clipId) {
        return false;
    }
    if (inverse.clipId.length === 0 || inverse.trackId !== action.trackId) {
        return false;
    }
    return (
        drawClipExpectedPlacementsMatch(action, inverse) &&
        redo.clipId === inverse.clipId &&
        redo.trackId === action.trackId &&
        redo.startBeat === action.startBeat &&
        redo.endBeat === action.endBeat &&
        redo.name === action.name &&
        redo.type === action.type &&
        valuesEqual(inverse.ripplePlan, redo.ripplePlan)
    );
}

export function isDrawClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'drawClip' ||
        entry.inverseAction?.type !== 'discardDrawnClip' ||
        entry.redoAction?.type !== 'restoreDrawnClip'
    ) {
        return false;
    }
    const action = entry.action.payload;
    if (
        action.trackId.length === 0 ||
        !isForwardBeatSpan(action.startBeat, action.endBeat) ||
        typeof action.ripple !== 'boolean'
    ) {
        return false;
    }
    return drawClipHalvesAgree(action, entry.inverseAction.payload, entry.redoAction.payload);
}

export function isDuplicateClipAtSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'duplicateClipAt' ||
        entry.inverseAction?.type !== 'discardDuplicatedClip' ||
        entry.redoAction !== undefined
    ) {
        return false;
    }
    const action = entry.action.payload;
    if (
        action.clipId.length === 0 ||
        action.destinationTrackId.length === 0 ||
        !Number.isFinite(action.startBeat) ||
        action.startBeat < 0
    ) {
        return false;
    }
    const copyId = entry.inverseAction.payload.clipId;
    // Materialization pins the copy id into the payload before the write is
    // recorded, so a persisted entry always names the exact copy its inverse
    // removes — the addClip `id === inverse clip id` bar, on this action's own
    // field.
    return typeof action.targetClipId === 'string' && action.targetClipId.length > 0 && action.targetClipId === copyId;
}

function isValidMoveTarget(move: unknown): move is { clipId: string; trackId: string; startBeat: number } {
    return (
        isRecord(move) &&
        typeof move.clipId === 'string' &&
        move.clipId.length > 0 &&
        typeof move.trackId === 'string' &&
        move.trackId.length > 0 &&
        typeof move.startBeat === 'number' &&
        Number.isFinite(move.startBeat) &&
        move.startBeat >= 0
    );
}

type RestoreClipMovesPayload = Extract<AppAction, { type: 'restoreClipMoves' }>['payload'];
type MoveClipsPayload = Extract<AppAction, { type: 'moveClips' }>['payload'];
type RestoreClipMovesPayloadWithPlacements = RestoreClipMovesPayload & {
    expectedPlacements: NonNullable<RestoreClipMovesPayload['expectedPlacements']>;
};

function hasRestoreMoveArrays(payload: RestoreClipMovesPayload): payload is RestoreClipMovesPayloadWithPlacements {
    return (
        Array.isArray(payload.movedClips) &&
        Array.isArray(payload.neighborShifts) &&
        Array.isArray(payload.expectedPlacements) &&
        isValidExpectedPlacements(payload.expectedPlacements)
    );
}

function collectClipIds(
    clips: readonly { readonly clipId?: unknown }[],
    excludedIds?: ReadonlySet<string>
): Set<string> | null {
    const clipIds = new Set<string>();
    for (const clip of clips) {
        const clipId = clip.clipId;
        if (typeof clipId !== 'string' || clipId.length === 0 || excludedIds?.has(clipId) || clipIds.has(clipId)) {
            return null;
        }
        clipIds.add(clipId);
    }
    return clipIds;
}

function setContainsAll(required: ReadonlySet<string>, superset: ReadonlySet<string>): boolean {
    for (const clipId of required) {
        if (!superset.has(clipId)) {
            return false;
        }
    }
    return true;
}

function moveClipsPlacementsCoverAllTargets(payload: RestoreClipMovesPayload): boolean {
    if (!hasRestoreMoveArrays(payload)) {
        return false;
    }
    const movedIds = collectClipIds(payload.movedClips);
    if (!movedIds) {
        return false;
    }
    const neighborIds = collectClipIds(payload.neighborShifts, movedIds);
    if (!neighborIds) {
        return false;
    }
    const placementIds = collectClipIds(payload.expectedPlacements);
    if (!placementIds) {
        return false;
    }
    if (placementIds.size !== movedIds.size + neighborIds.size) {
        return false;
    }
    return setContainsAll(movedIds, placementIds) && setContainsAll(neighborIds, placementIds);
}

function isMoveClipsRequestValid(action: MoveClipsPayload): boolean {
    return (
        typeof action.ripple === 'boolean' &&
        Array.isArray(action.moves) &&
        action.moves.length > 0 &&
        action.moves.every(isValidMoveTarget)
    );
}

function isMoveClipsInverseValid(action: MoveClipsPayload, inverse: RestoreClipMovesPayload): boolean {
    if (!Array.isArray(inverse.movedClips) || inverse.movedClips.length === 0) {
        return false;
    }
    const requestedClipIds = new Set(action.moves.map((move) => move.clipId));
    // The inverse may only restore clips the recorded move requested; the
    // neighbor shifts may name any clip (a later move's plan can shift an
    // earlier-moved clip), and their payload shape is contract-enforced.
    const movedValid = inverse.movedClips.every(
        (restored) => isValidMoveTarget(restored) && requestedClipIds.has(restored.clipId)
    );
    return movedValid && moveClipsPlacementsCoverAllTargets(inverse);
}

function isMoveClipsRedoValid(
    inverse: RestoreClipMovesPayload,
    redo: RestoreClipMovesPayload,
    mirror: MirroredRestoreClipMovesPayload
): boolean {
    if (!Array.isArray(redo.movedClips) || !Array.isArray(redo.neighborShifts)) {
        return false;
    }
    const redoMovedValid =
        redo.movedClips.length === inverse.movedClips.length &&
        redo.movedClips.every(
            (moved, index) => isValidMoveTarget(moved) && moved.clipId === inverse.movedClips[index]?.clipId
        );
    if (!redoMovedValid || !moveClipsPlacementsCoverAllTargets(redo)) {
        return false;
    }
    return valuesEqual(redo, mirror);
}

export function isMoveClipsSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'moveClips' ||
        entry.inverseAction?.type !== 'restoreClipMoves' ||
        entry.redoAction?.type !== 'restoreClipMoves'
    ) {
        return false;
    }
    const action = entry.action.payload;
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isMoveClipsRequestValid(action) || !isMoveClipsInverseValid(action, inverse)) {
        return false;
    }
    const mirror = mirrorRestoreClipMovesPayload(inverse);
    if (mirror === null) {
        return false;
    }
    return isMoveClipsRedoValid(inverse, redo, mirror);
}
