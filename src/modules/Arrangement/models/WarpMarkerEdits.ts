import { createWarpMarker, type WarpState } from './WarpMarker';

export function addManualMarkerToState(state: WarpState, beat: number, clipStartTempo?: number): WarpState {
    const marker = createWarpMarker(beat, beat, { origin: 'user' });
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
