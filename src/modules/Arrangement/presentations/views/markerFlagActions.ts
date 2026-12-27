import { executeUserAppAction } from '#/modules/Command/useCases';

import { markerStore } from '../../stores/markerStore';

import type { createMusicalPositionProjector } from '#/modules/Transport/useCases';

type MusicalPositionProjector = ReturnType<typeof createMusicalPositionProjector>;

/** "bar 9, beat 1", counted through the meter map. */
export function describeMarkerPosition(beat: number, project: MusicalPositionProjector): string {
    const { barIndex, beatInBar } = project(beat);
    return `bar ${String(barIndex + 1)}, beat ${String(Math.floor(beatInBar) + 1)}`;
}

export function addMarkerAt(beat: number): void {
    void executeUserAppAction({ type: 'addMarker', payload: { beat: Math.floor(beat), name: 'New Marker' } });
}

export function setMarkerFlagColor(markerId: string, color: string): void {
    void executeUserAppAction({ type: 'setMarkerColor', payload: { markerId, color } });
}

/** An empty name, or the one the marker has, changes nothing. */
export function renameMarkerFlag(markerId: string, name: string): void {
    const trimmed = name.trim();
    const current = markerStore.value?.markers.find((marker) => marker.id === markerId)?.name;
    if (trimmed && trimmed !== current) {
        void executeUserAppAction({ type: 'renameMarker', payload: { markerId, name: trimmed } });
    }
}

export function dragMarkerFlagTo(markerId: string, beat: number): void {
    void executeUserAppAction({ type: 'moveMarker', payload: { markerId, beat } });
}

/** Where the marker stands in the project now, which the last render may not show yet. */
export function readMarkerBeat(markerId: string): number | null {
    return markerStore.value?.markers.find((marker) => marker.id === markerId)?.beat ?? null;
}

/** Resolves true once the marker stands on the beat; a refused action leaves it false. */
export async function moveMarkerFlag(markerId: string, beat: number): Promise<boolean> {
    await executeUserAppAction({ type: 'moveMarker', payload: { markerId, beat } });
    return markerStore.value?.markers.some((marker) => marker.id === markerId && marker.beat === beat) ?? false;
}

/** Resolves true once the marker is gone; a refused action leaves it false. */
export async function removeMarkerFlag(markerId: string): Promise<boolean> {
    await executeUserAppAction({ type: 'removeMarker', payload: { markerId } });
    return !(markerStore.value?.markers.some((marker) => marker.id === markerId) ?? false);
}
