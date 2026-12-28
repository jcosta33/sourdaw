import { computeResizedSectionSpan } from '../../../models/MarkerSectionBeats';
import { markerStore } from '../../../stores/markerStore';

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
            const { startBeat, endBeat } = computeResizedSectionSpan(
                newStartBeat,
                newEndBeat,
                state1.endBeat - state1.startBeat
            );
            return { ...state1, startBeat, endBeat };
        }),
    });
}
