import { markerStore } from '../../../stores/markerStore';

export function clampMarkerBeat(beat: number): number {
    return Math.max(0, beat);
}

export function moveMarker(markerId: string, newBeat: number): void {
    const state = markerStore.value;
    if (!state) {
        return;
    }
    const beat = clampMarkerBeat(newBeat);
    markerStore.set({
        ...state,
        markers: state.markers.map((message) => (message.id === markerId ? { ...message, beat } : message)),
    });
}
