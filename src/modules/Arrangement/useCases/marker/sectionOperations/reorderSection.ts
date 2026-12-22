import { markerStore } from '../../../stores/markerStore';

type SectionSpan = { startBeat: number; endBeat: number };

export function computeReorderedSectionPair(
    current: SectionSpan,
    neighbor: SectionSpan,
    direction: 'left' | 'right'
): { current: SectionSpan; neighbor: SectionSpan } {
    const currentDuration = current.endBeat - current.startBeat;
    const neighborDuration = neighbor.endBeat - neighbor.startBeat;

    if (direction === 'left') {
        const newCurrentStart = neighbor.startBeat;
        const newNeighborStart = newCurrentStart + currentDuration;
        return {
            current: { startBeat: newCurrentStart, endBeat: newCurrentStart + currentDuration },
            neighbor: { startBeat: newNeighborStart, endBeat: newNeighborStart + neighborDuration },
        };
    }

    const newNeighborStart = current.startBeat;
    const newCurrentStart = newNeighborStart + neighborDuration;
    return {
        current: { startBeat: newCurrentStart, endBeat: newCurrentStart + currentDuration },
        neighbor: { startBeat: newNeighborStart, endBeat: newNeighborStart + neighborDuration },
    };
}

export function reorderSection(sectionId: string, direction: 'left' | 'right'): void {
    const state = markerStore.value;
    if (!state) {
        return;
    }
    const sections = [...state.sections];
    const index = sections.findIndex((state1) => state1.id === sectionId);
    if (index < 0) {
        return;
    }
    const targetIndex = direction === 'left' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= sections.length) {
        return;
    }

    const current = sections[index]!;
    const neighbor = sections[targetIndex]!;
    const reordered = computeReorderedSectionPair(current, neighbor, direction);
    sections[targetIndex] = { ...current, ...reordered.current };
    sections[index] = { ...neighbor, ...reordered.neighbor };

    markerStore.set({ ...state, sections });
}
