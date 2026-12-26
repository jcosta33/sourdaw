import { getMarkerState } from '#/modules/Arrangement/useCases';

/**
 * The beats a marker jump stops at, in order: every marker and every section start, each beat once.
 * A section needs no marker at its start to be a place in the song.
 */
export function getTimelineStops(): number[] {
    const state = getMarkerState();
    if (!state) {
        return [];
    }
    const beats = [
        ...state.markers.map((marker) => marker.beat),
        ...state.sections.map((section) => section.startBeat),
    ];
    return [...new Set(beats)].sort((first, second) => first - second);
}
