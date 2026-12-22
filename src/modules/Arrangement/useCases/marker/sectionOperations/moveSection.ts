import { markerStore } from '../../../stores/markerStore';

export function clampSectionStartBeat(startBeat: number): number {
    return Math.max(0, startBeat);
}

export function moveSection(sectionId: string, newStartBeat: number): void {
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
            const duration = state1.endBeat - state1.startBeat;
            const startBeat = clampSectionStartBeat(newStartBeat);
            return { ...state1, startBeat, endBeat: startBeat + duration };
        }),
    });
}
