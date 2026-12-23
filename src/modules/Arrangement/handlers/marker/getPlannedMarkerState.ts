import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { insertAtListRestoreSlot } from '../../models/ListRestoreSlot';
import { createMarker, createSection } from '../../models/Marker';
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

function applyMarkerAction(state: MarkerStoreState, action: AppAction): MarkerStoreState | null {
    if (action.type === 'addMarker') {
        const base = createMarker(action.payload.beat, action.payload.name);
        const marker = {
            ...base,
            id: action.payload.markerId ?? base.id,
            color: action.payload.color ?? base.color,
        };
        return { ...state, markers: insertAtListRestoreSlot(state.markers, marker, action.payload) };
    }
    if (action.type === 'renameMarker') {
        return {
            ...state,
            markers: state.markers.map((marker) =>
                marker.id === action.payload.markerId ? { ...marker, name: action.payload.name } : marker
            ),
        };
    }
    if (action.type === 'setMarkerColor') {
        return {
            ...state,
            markers: state.markers.map((marker) =>
                marker.id === action.payload.markerId ? { ...marker, color: action.payload.color } : marker
            ),
        };
    }
    if (action.type === 'moveMarker') {
        const beat = clampMarkerBeat(action.payload.beat);
        return {
            ...state,
            markers: state.markers.map((marker) =>
                marker.id === action.payload.markerId ? { ...marker, beat } : marker
            ),
        };
    }
    if (action.type === 'removeMarker') {
        return {
            ...state,
            markers: state.markers.filter((marker) => marker.id !== action.payload.markerId),
        };
    }
    return null;
}

function applySectionAction(state: MarkerStoreState, action: AppAction): MarkerStoreState {
    if (action.type === 'addSection') {
        const base = createSection(action.payload.startBeat, action.payload.endBeat, action.payload.name);
        const section = {
            ...base,
            id: action.payload.sectionId ?? base.id,
            color: action.payload.color ?? base.color,
        };
        return { ...state, sections: insertAtListRestoreSlot(state.sections, section, action.payload) };
    }
    if (action.type === 'renameSection') {
        return {
            ...state,
            sections: state.sections.map((section) =>
                section.id === action.payload.sectionId ? { ...section, name: action.payload.name } : section
            ),
        };
    }
    if (action.type === 'setSectionColor') {
        return {
            ...state,
            sections: state.sections.map((section) =>
                section.id === action.payload.sectionId ? { ...section, color: action.payload.color } : section
            ),
        };
    }
    if (action.type === 'moveSection') {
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
    if (action.type === 'resizeSection') {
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
    if (action.type === 'reorderSection') {
        return {
            ...state,
            sections: applyReorderSection(state.sections, action.payload.sectionId, action.payload.direction),
        };
    }
    if (action.type === 'removeSection') {
        return {
            ...state,
            sections: state.sections.filter((section) => section.id !== action.payload.sectionId),
        };
    }
    if (action.type === 'restoreSectionBeats') {
        const restored = applyRestoredSectionBeats(state.sections, action.payload.sections);
        if (restored) {
            return { ...state, sections: restored };
        }
    }
    return state;
}

function applyActionToMarkerState(state: MarkerStoreState, action: AppAction): MarkerStoreState {
    return applyMarkerAction(state, action) ?? applySectionAction(state, action);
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
