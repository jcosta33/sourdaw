import { type HandlerValidationContext } from '#/utils/handlerContract';

import { type MarkerStoreState } from '../../stores/markerStore';
import { clampMarkerBeat } from '../../useCases/marker/markerOperations/moveMarker';
import { clampSectionStartBeat } from '../../useCases/marker/sectionOperations/moveSection';
import { computeReorderedSectionPair } from '../../useCases/marker/sectionOperations/reorderSection';
import { computeResizedSectionSpan } from '../../useCases/marker/sectionOperations/resizeSection';
import { applyRestoredSectionBeats } from '../../useCases/marker/sectionOperations/restoreSectionBeats';
import { getMarkerState } from '../../useCases/timelineQueries';

export function getPlannedMarkerState(context?: HandlerValidationContext): MarkerStoreState | null {
    const initial = getMarkerState();
    if (!initial || !context || context.actionIndex === 0) {
        return initial;
    }

    let markers = [...initial.markers];
    let sections = [...initial.sections];

    for (const action of context.actions.slice(0, context.actionIndex)) {
        switch (action.type) {
            case 'moveMarker': {
                const beat = clampMarkerBeat(action.payload.beat);
                markers = markers.map((marker) =>
                    marker.id === action.payload.markerId ? { ...marker, beat } : marker
                );
                break;
            }
            case 'moveSection': {
                sections = sections.map((section) => {
                    if (section.id !== action.payload.sectionId) {
                        return section;
                    }
                    const duration = section.endBeat - section.startBeat;
                    const startBeat = clampSectionStartBeat(action.payload.startBeat);
                    return { ...section, startBeat, endBeat: startBeat + duration };
                });
                break;
            }
            case 'resizeSection': {
                sections = sections.map((section) => {
                    if (section.id !== action.payload.sectionId) {
                        return section;
                    }
                    const { startBeat, endBeat } = computeResizedSectionSpan(
                        action.payload.startBeat,
                        action.payload.endBeat
                    );
                    return { ...section, startBeat, endBeat };
                });
                break;
            }
            case 'reorderSection': {
                const index = sections.findIndex((section) => section.id === action.payload.sectionId);
                const targetIndex = action.payload.direction === 'left' ? index - 1 : index + 1;
                if (index < 0 || targetIndex < 0 || targetIndex >= sections.length) {
                    break;
                }
                const current = sections[index]!;
                const neighbor = sections[targetIndex]!;
                const reordered = computeReorderedSectionPair(current, neighbor, action.payload.direction);
                const nextSections = [...sections];
                nextSections[targetIndex] = { ...current, ...reordered.current };
                nextSections[index] = { ...neighbor, ...reordered.neighbor };
                sections = nextSections;
                break;
            }
            case 'removeMarker': {
                markers = markers.filter((marker) => marker.id !== action.payload.markerId);
                break;
            }
            case 'removeSection': {
                sections = sections.filter((section) => section.id !== action.payload.sectionId);
                break;
            }
            case 'restoreSectionBeats': {
                const restored = applyRestoredSectionBeats(sections, action.payload.sections);
                if (restored) {
                    sections = restored;
                }
                break;
            }
            default:
                break;
        }
    }

    return { markers, sections };
}
