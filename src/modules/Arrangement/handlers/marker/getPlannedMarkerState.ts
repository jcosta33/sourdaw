import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import {
    applyRestoredSectionBeats,
    clampMarkerBeat,
    clampSectionStartBeat,
    computeReorderedSectionPair,
    computeResizedSectionSpan,
} from '../../models/MarkerSectionBeats';
import { type MarkerStoreState } from '../../stores/markerStore';
import { getMarkerState } from '../../useCases/timelineQueries';

function applyReorderSection(
    sections: MarkerStoreState['sections'],
    sectionId: string,
    direction: 'left' | 'right'
): MarkerStoreState['sections'] {
    const index = sections.findIndex((section) => section.id === sectionId);
    const targetIndex = direction === 'left' ? index - 1 : index + 1;
    const current = sections[index];
    const neighbor = sections[targetIndex];
    if (!current || !neighbor) {
        return sections;
    }
    const reordered = computeReorderedSectionPair(current, neighbor, direction);
    const nextSections = [...sections];
    nextSections[targetIndex] = { ...current, ...reordered.current };
    nextSections[index] = { ...neighbor, ...reordered.neighbor };
    return nextSections;
}

function applyActionToMarkerState(state: MarkerStoreState, action: AppAction): MarkerStoreState {
    switch (action.type) {
        case 'moveMarker': {
            const beat = clampMarkerBeat(action.payload.beat);
            return {
                ...state,
                markers: state.markers.map((marker) =>
                    marker.id === action.payload.markerId ? { ...marker, beat } : marker
                ),
            };
        }
        case 'moveSection': {
            return {
                ...state,
                sections: state.sections.map((section) => {
                    if (section.id !== action.payload.sectionId) {
                        return section;
                    }
                    const duration = section.endBeat - section.startBeat;
                    const startBeat = clampSectionStartBeat(action.payload.startBeat);
                    return { ...section, startBeat, endBeat: startBeat + duration };
                }),
            };
        }
        case 'resizeSection': {
            return {
                ...state,
                sections: state.sections.map((section) => {
                    if (section.id !== action.payload.sectionId) {
                        return section;
                    }
                    const { startBeat, endBeat } = computeResizedSectionSpan(
                        action.payload.startBeat,
                        action.payload.endBeat
                    );
                    return { ...section, startBeat, endBeat };
                }),
            };
        }
        case 'reorderSection':
            return {
                ...state,
                sections: applyReorderSection(state.sections, action.payload.sectionId, action.payload.direction),
            };
        case 'removeMarker':
            return {
                ...state,
                markers: state.markers.filter((marker) => marker.id !== action.payload.markerId),
            };
        case 'removeSection':
            return {
                ...state,
                sections: state.sections.filter((section) => section.id !== action.payload.sectionId),
            };
        case 'restoreSectionBeats': {
            const restored = applyRestoredSectionBeats(state.sections, action.payload.sections);
            if (restored) {
                return { ...state, sections: restored };
            }
            return state;
        }
        default:
            return state;
    }
}

export function getPlannedMarkerState(context?: HandlerValidationContext): MarkerStoreState | null {
    const initial = getMarkerState();
    if (!initial || !context || context.actionIndex === 0) {
        return initial;
    }

    let state: MarkerStoreState = { markers: [...initial.markers], sections: [...initial.sections] };
    for (const action of context.actions.slice(0, context.actionIndex)) {
        state = applyActionToMarkerState(state, action);
    }
    return state;
}
