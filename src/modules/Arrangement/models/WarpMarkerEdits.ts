import { canInsertWarpMarker, resolveWarpMap, sourceAtWarpedBeat } from '#/utils/audioWarpMap';

import { createWarpMarker, type WarpState } from './WarpMarker';

export function addManualMarkerToState(
    state: WarpState,
    warpedBeat: number,
    projectBaseTempo: number,
    clipStartTempo: number | undefined
): WarpState {
    const map = resolveWarpMap(state, projectBaseTempo);
    let originalBeat = warpedBeat;
    if (map !== null && !map.isIdentity) {
        originalBeat = (sourceAtWarpedBeat(map, warpedBeat) * map.referenceTempo) / 60;
    }

    const marker = createWarpMarker(originalBeat, warpedBeat, { origin: 'user' });
    if (map !== null && !canInsertWarpMarker(state.markers, marker, map)) {
        return state;
    }

    const shouldStampOriginalTempo =
        state.originalTempo === null &&
        state.markers.length === 0 &&
        typeof clipStartTempo === 'number' &&
        Number.isFinite(clipStartTempo) &&
        clipStartTempo > 0;
    return {
        ...state,
        originalTempo: shouldStampOriginalTempo ? clipStartTempo : state.originalTempo,
        markers: [...state.markers, marker].sort((left, right) => left.originalBeat - right.originalBeat),
    };
}

export function removeMarkersFromState(state: WarpState, markerIds: readonly string[]): WarpState {
    return { ...state, markers: state.markers.filter((marker) => !markerIds.includes(marker.id)) };
}

export function toggleMarkerLockInState(state: WarpState, markerId: string): WarpState {
    return {
        ...state,
        markers: state.markers.map((marker) =>
            marker.id === markerId ? { ...marker, locked: !(marker.locked ?? false) } : marker
        ),
    };
}
