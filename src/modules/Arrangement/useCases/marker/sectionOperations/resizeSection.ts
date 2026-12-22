import { markerStore } from '../../../stores/markerStore';

const MIN_DURATION = 4;

export function computeResizedSectionSpan(startBeat: number, endBeat: number): { startBeat: number; endBeat: number } {
    const clampedStart = Math.max(0, startBeat);
    return { startBeat: clampedStart, endBeat: Math.max(clampedStart + MIN_DURATION, endBeat) };
}

export function resizeSection(sectionId: string, newStartBeat: number, newEndBeat: number): void {
    const state = markerStore.value;
    if (!state) {
        return;
    }
    markerStore.set({
        ...state,
        sections: state.sections.map((state1) => {
            if (state1.id !== sectionId) {
                return state1;
            }
            const { startBeat, endBeat } = computeResizedSectionSpan(newStartBeat, newEndBeat);
            return { ...state1, startBeat, endBeat };
        }),
    });
}
