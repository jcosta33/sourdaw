import { type MarkerStoreState } from '../../stores/markerStore';

import { type DeleteGlobalTimeOperation, type InsertGlobalTimeOperation } from './globalTimeOperationInput';

function prepareInsertedMarkerState(state: MarkerStoreState, operation: InsertGlobalTimeOperation): MarkerStoreState {
    let changed = false;
    const markers = [];
    for (const marker of state.markers) {
        if (marker.beat < operation.atBeat) {
            markers.push(marker);
            continue;
        }
        changed = true;
        markers.push({ ...marker, beat: marker.beat + operation.durationBeats });
    }
    const sections = [];
    for (const section of state.sections) {
        if (section.endBeat <= operation.atBeat) {
            sections.push(section);
            continue;
        }
        if (section.startBeat >= operation.atBeat) {
            changed = true;
            sections.push({
                ...section,
                startBeat: section.startBeat + operation.durationBeats,
                endBeat: section.endBeat + operation.durationBeats,
            });
            continue;
        }
        changed = true;
        sections.push({ ...section, endBeat: section.endBeat + operation.durationBeats });
    }
    if (!changed) {
        return state;
    }
    return { ...state, markers, sections };
}

function allocateRightSectionFragmentId(input: {
    sourceId: string;
    operation: DeleteGlobalTimeOperation;
    usedIds: Set<string>;
}): string {
    const baseId = `${input.sourceId}:time-delete-right:${input.operation.startBeat}:${input.operation.endBeat}`;
    let candidate = baseId;
    let suffix = 1;
    while (input.usedIds.has(candidate)) {
        candidate = `${baseId}:${suffix}`;
        suffix += 1;
    }
    input.usedIds.add(candidate);
    return candidate;
}

type DeletedSectionPlan = {
    changed: boolean;
    sections: MarkerStoreState['sections'];
};

function planDeletedSection(
    section: MarkerStoreState['sections'][number],
    operation: DeleteGlobalTimeOperation,
    duration: number,
    usedSectionIds: Set<string>
): DeletedSectionPlan {
    if (section.endBeat <= operation.startBeat) {
        return { changed: false, sections: [section] };
    }
    if (section.startBeat >= operation.endBeat) {
        return {
            changed: true,
            sections: [
                {
                    ...section,
                    startBeat: section.startBeat - duration,
                    endBeat: section.endBeat - duration,
                },
            ],
        };
    }
    if (section.startBeat >= operation.startBeat && section.endBeat <= operation.endBeat) {
        return { changed: true, sections: [] };
    }
    if (section.startBeat < operation.startBeat && section.endBeat > operation.endBeat) {
        const rightSectionId = allocateRightSectionFragmentId({
            sourceId: section.id,
            operation,
            usedIds: usedSectionIds,
        });
        return {
            changed: true,
            sections: [
                {
                    ...section,
                    endBeat: operation.startBeat,
                    name: `${section.name} (L)`,
                },
                {
                    ...section,
                    id: rightSectionId,
                    startBeat: operation.startBeat,
                    endBeat: section.endBeat - duration,
                    name: `${section.name} (R)`,
                },
            ],
        };
    }
    if (section.startBeat < operation.startBeat) {
        return { changed: true, sections: [{ ...section, endBeat: operation.startBeat }] };
    }
    return {
        changed: true,
        sections: [
            {
                ...section,
                startBeat: operation.startBeat,
                endBeat: section.endBeat - duration,
            },
        ],
    };
}

function prepareDeletedMarkerState(state: MarkerStoreState, operation: DeleteGlobalTimeOperation): MarkerStoreState {
    const duration = operation.endBeat - operation.startBeat;
    let changed = false;
    const markers = [];
    for (const marker of state.markers) {
        if (marker.beat >= operation.startBeat && marker.beat < operation.endBeat) {
            changed = true;
            continue;
        }
        if (marker.beat >= operation.endBeat) {
            changed = true;
            markers.push({ ...marker, beat: marker.beat - duration });
            continue;
        }
        markers.push(marker);
    }

    const sections = [];
    const usedSectionIds = new Set(state.sections.map((section) => section.id));
    for (const section of state.sections) {
        const planned = planDeletedSection(section, operation, duration, usedSectionIds);
        if (planned.changed) {
            changed = true;
        }
        sections.push(...planned.sections);
    }

    if (!changed) {
        return state;
    }
    return { ...state, markers, sections };
}

export const prepareGlobalTimeOperationMarkers = {
    prepareInsertedMarkerState,
    prepareDeletedMarkerState,
};
