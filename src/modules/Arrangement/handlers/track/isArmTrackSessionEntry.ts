import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type ArmTrackPayload = Extract<AppAction, { type: 'armTrack' }>['payload'];
type RoutePair = { readonly trackId: string | null; readonly ownerId: string | null };

function hasArmValuePair(forward: ArmTrackPayload, inverse: ArmTrackPayload, redo: ArmTrackPayload): boolean {
    return (
        Object.is(inverse.armed, redo.expectedArmed) &&
        Object.is(inverse.expectedArmed, forward.armed) &&
        Object.is(redo.armed, forward.armed)
    );
}

function matchesOptionalRouteCopy(value: string | null | undefined, forwardValue: string | null | undefined): boolean {
    if (forwardValue === undefined) {
        return value === undefined;
    }
    return Object.is(value, forwardValue);
}

function hasMatchingRedoRoute(forward: ArmTrackPayload, redo: ArmTrackPayload): boolean {
    if (redo.midiInputOwnerId === undefined) {
        return false;
    }
    if (forward.midiInputOwnerId !== undefined && !Object.is(redo.midiInputOwnerId, forward.midiInputOwnerId)) {
        return false;
    }
    return (
        matchesOptionalRouteCopy(redo.midiInputTrackId, forward.midiInputTrackId) &&
        matchesOptionalRouteCopy(redo.expectedMidiInputTrackId, forward.expectedMidiInputTrackId) &&
        matchesOptionalRouteCopy(redo.expectedMidiInputOwnerId, forward.expectedMidiInputOwnerId)
    );
}

function hasCompleteArmRoute(inverse: ArmTrackPayload): boolean {
    return (
        inverse.midiInputTrackId !== undefined &&
        inverse.expectedMidiInputTrackId !== undefined &&
        inverse.midiInputOwnerId !== undefined &&
        inverse.expectedMidiInputOwnerId !== undefined
    );
}

function routeGuardFailed(forward: ArmTrackPayload, prev: RoutePair): boolean {
    if (forward.expectedMidiInputTrackId !== undefined && forward.expectedMidiInputTrackId !== prev.trackId) {
        return true;
    }
    return forward.expectedMidiInputOwnerId !== undefined && forward.expectedMidiInputOwnerId !== prev.ownerId;
}

function matchesUnroutedArmExpectation(
    trackId: string,
    prev: RoutePair,
    next: RoutePair,
    redoOwnerId: string | null
): boolean {
    if (next.trackId === prev.trackId && next.ownerId === prev.ownerId) {
        return true;
    }
    return next.trackId === trackId && next.ownerId === redoOwnerId;
}

function matchArmRouteBranches(
    forward: ArmTrackPayload,
    prev: RoutePair,
    next: RoutePair,
    redoOwnerId: string | null
): boolean {
    if (routeGuardFailed(forward, prev)) {
        return next.trackId === prev.trackId && next.ownerId === prev.ownerId;
    }
    if (forward.midiInputTrackId !== undefined) {
        return next.trackId === forward.midiInputTrackId && next.ownerId === redoOwnerId;
    }
    if (forward.armed) {
        return matchesUnroutedArmExpectation(forward.trackId, prev, next, redoOwnerId);
    }
    if (prev.trackId === forward.trackId) {
        return next.trackId === null && next.ownerId === redoOwnerId;
    }
    return next.trackId === prev.trackId && next.ownerId === prev.ownerId;
}

function hasMatchingInverseRouteGuard(
    forward: ArmTrackPayload,
    inverse: ArmTrackPayload,
    redoOwnerId: string | null
): boolean {
    const prevTrackId = inverse.midiInputTrackId;
    const prevOwnerId = inverse.midiInputOwnerId;
    const nextTrackId = inverse.expectedMidiInputTrackId;
    const nextOwnerId = inverse.expectedMidiInputOwnerId;
    if (prevTrackId === undefined || prevOwnerId === undefined) {
        return false;
    }
    if (nextTrackId === undefined || nextOwnerId === undefined) {
        return false;
    }
    return matchArmRouteBranches(
        forward,
        { trackId: prevTrackId, ownerId: prevOwnerId },
        { trackId: nextTrackId, ownerId: nextOwnerId },
        redoOwnerId
    );
}

function hasMatchingArmLegs(forward: ArmTrackPayload, inverse: ArmTrackPayload, redo: ArmTrackPayload): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }
    if (!hasArmValuePair(forward, inverse, redo) || !hasCompleteArmRoute(inverse)) {
        return false;
    }
    if (!hasMatchingRedoRoute(forward, redo) || redo.midiInputOwnerId === undefined) {
        return false;
    }
    return hasMatchingInverseRouteGuard(forward, inverse, redo.midiInputOwnerId);
}

/**
 * Validates an armTrack entry against the route and arm guards `describe` emits. Unguarded arm legs
 * are never genuine descriptions: even a manual arm captures expectations for its inverse and redo.
 */
export function isArmTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'armTrack') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'armTrack' || redoAction?.type !== 'armTrack') {
        return false;
    }
    return hasMatchingArmLegs(action.payload, inverseAction.payload, redoAction.payload);
}
