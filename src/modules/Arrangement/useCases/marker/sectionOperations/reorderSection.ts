import { computeReorderedSectionPair, resolveSectionReorderPair } from '../../../models/MarkerSectionBeats';
import { markerStore } from '../../../stores/markerStore';

export function reorderSection(sectionId: string, direction: 'left' | 'right'): void {
    const state = markerStore.value;
    if (!state) {
        return;
    }

    const sections = [...state.sections];
    const resolution = resolveSectionReorderPair(sections, sectionId, direction);
    if (!resolution) {
        return;
    }

    const reordered = computeReorderedSectionPair(resolution.current, resolution.neighbor, direction);
    sections[resolution.targetIndex] = { ...resolution.current, ...reordered.current };
    sections[resolution.index] = { ...resolution.neighbor, ...reordered.neighbor };

    markerStore.set({ ...state, sections });
}
