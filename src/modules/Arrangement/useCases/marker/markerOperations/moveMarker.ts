import { clampMarkerBeat } from '../../../models/MarkerSectionBeats';
import { markerStore } from '../../../stores/markerStore';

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
