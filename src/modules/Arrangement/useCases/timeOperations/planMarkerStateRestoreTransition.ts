import { type MarkerStoreState } from '../../stores/markerStore';

import { timeOperationStateCodec } from './timeOperationStateCodec';

export type PlannedMarkerStateRestoreTransition = {
    capturedMarkerState: MarkerStoreState;
    capturedMarkerSnapshot: unknown;
    replacementMarkerState: MarkerStoreState;
    replacementMarkerSnapshot: unknown;
    markerHasChanges: boolean;
};

type EntityListTransition<TItem extends { id: string }> = {
    hasChanges: boolean;
    items: TItem[];
};

function cloneItem<TItem>(item: TItem): TItem {
    return structuredClone(item);
}

function indexById<TItem extends { id: string }>(items: readonly TItem[]): Map<string, TItem> {
    const map = new Map<string, TItem>();
    for (const item of items) {
        map.set(item.id, item);
    }
    return map;
}

function findInsertionIndex<TItem extends { id: string }>(
    replacement: readonly TItem[],
    replacementIndex: number,
    merged: readonly TItem[]
): number {
    const mergedIndexById = new Map<string, number>();
    for (let index = 0; index < merged.length; index += 1) {
        const item = merged[index];
        if (item) {
            mergedIndexById.set(item.id, index);
        }
    }

    for (let successorIndex = replacementIndex + 1; successorIndex < replacement.length; successorIndex += 1) {
        const successor = replacement[successorIndex];
        if (!successor) {
            continue;
        }
        const mergedIndex = mergedIndexById.get(successor.id);
        if (mergedIndex !== undefined) {
            return mergedIndex;
        }
    }

    for (let predecessorIndex = replacementIndex - 1; predecessorIndex >= 0; predecessorIndex -= 1) {
        const predecessor = replacement[predecessorIndex];
        if (!predecessor) {
            continue;
        }
        const mergedIndex = mergedIndexById.get(predecessor.id);
        if (mergedIndex !== undefined) {
            return mergedIndex + 1;
        }
    }

    return Math.min(replacementIndex, merged.length);
}

type EntityWriteSet = {
    removedIds: Set<string>;
    modifiedIds: Set<string>;
    addedIds: Set<string>;
};

function survivingOrderMatches<TItem extends { id: string }>(
    expected: readonly TItem[],
    replacement: readonly TItem[],
    removedIds: ReadonlySet<string>,
    addedIds: ReadonlySet<string>
): boolean {
    const expectedSurviving = expected.filter((item) => !removedIds.has(item.id)).map((item) => item.id);
    const replacementSurviving = replacement.filter((item) => !addedIds.has(item.id)).map((item) => item.id);
    if (expectedSurviving.length !== replacementSurviving.length) {
        return false;
    }
    for (let index = 0; index < expectedSurviving.length; index += 1) {
        if (expectedSurviving[index] !== replacementSurviving[index]) {
            return false;
        }
    }
    return true;
}

function classifyEntityWriteSet<TItem extends { id: string }>(
    expected: readonly TItem[],
    replacement: readonly TItem[],
    expectedById: ReadonlyMap<string, TItem>,
    replacementById: ReadonlyMap<string, TItem>
): EntityWriteSet | null {
    const removedIds = new Set<string>();
    const modifiedIds = new Set<string>();
    for (const [id, expectedItem] of expectedById) {
        const replacementItem = replacementById.get(id);
        if (!replacementItem) {
            removedIds.add(id);
        } else if (!timeOperationStateCodec.valuesEqual(expectedItem, replacementItem)) {
            modifiedIds.add(id);
        }
    }

    const addedIds = new Set<string>();
    for (const id of replacementById.keys()) {
        if (!expectedById.has(id)) {
            addedIds.add(id);
        }
    }

    if (removedIds.size === 0 && addedIds.size === 0 && modifiedIds.size === 0) {
        return null;
    }
    if (!survivingOrderMatches(expected, replacement, removedIds, addedIds)) {
        return null;
    }
    return { removedIds, modifiedIds, addedIds };
}

function untouchedIdsMatchExpected<TItem extends { id: string }>(
    ids: ReadonlySet<string>,
    currentById: ReadonlyMap<string, TItem>,
    expectedById: ReadonlyMap<string, TItem>
): boolean {
    for (const id of ids) {
        const currentItem = currentById.get(id);
        const expectedItem = expectedById.get(id);
        if (!currentItem || !expectedItem || !timeOperationStateCodec.valuesEqual(currentItem, expectedItem)) {
            return false;
        }
    }
    return true;
}

function currentMatchesEntityGuards<TItem extends { id: string }>(
    currentById: ReadonlyMap<string, TItem>,
    expectedById: ReadonlyMap<string, TItem>,
    writeSet: EntityWriteSet
): boolean {
    if (!untouchedIdsMatchExpected(writeSet.removedIds, currentById, expectedById)) {
        return false;
    }
    if (!untouchedIdsMatchExpected(writeSet.modifiedIds, currentById, expectedById)) {
        return false;
    }
    for (const id of writeSet.addedIds) {
        if (currentById.has(id)) {
            return false;
        }
    }
    return true;
}

function mergeEntityList<TItem extends { id: string }>(
    current: readonly TItem[],
    replacement: readonly TItem[],
    replacementById: ReadonlyMap<string, TItem>,
    writeSet: EntityWriteSet
): TItem[] | null {
    const merged: TItem[] = [];
    for (const currentItem of current) {
        if (writeSet.removedIds.has(currentItem.id)) {
            continue;
        }
        if (writeSet.modifiedIds.has(currentItem.id)) {
            const replacementItem = replacementById.get(currentItem.id);
            if (!replacementItem) {
                return null;
            }
            merged.push(cloneItem(replacementItem));
            continue;
        }
        merged.push(cloneItem(currentItem));
    }

    for (let index = 0; index < replacement.length; index += 1) {
        const replacementItem = replacement[index];
        if (!replacementItem || !writeSet.addedIds.has(replacementItem.id)) {
            continue;
        }
        const insertionIndex = findInsertionIndex(replacement, index, merged);
        merged.splice(insertionIndex, 0, cloneItem(replacementItem));
    }

    return merged;
}

function planEntityListTransition<TItem extends { id: string }>(
    current: readonly TItem[],
    expected: readonly TItem[],
    replacement: readonly TItem[]
): EntityListTransition<TItem> | null {
    if (timeOperationStateCodec.valuesEqual(expected, replacement)) {
        return {
            hasChanges: false,
            items: current.map(cloneItem),
        };
    }

    if (timeOperationStateCodec.valuesEqual(current, expected)) {
        return {
            hasChanges: true,
            items: replacement.map(cloneItem),
        };
    }

    const currentById = indexById(current);
    const expectedById = indexById(expected);
    const replacementById = indexById(replacement);

    const writeSet = classifyEntityWriteSet(expected, replacement, expectedById, replacementById);
    if (!writeSet || !currentMatchesEntityGuards(currentById, expectedById, writeSet)) {
        return null;
    }

    const merged = mergeEntityList(current, replacement, replacementById, writeSet);
    if (!merged) {
        return null;
    }

    return {
        hasChanges: true,
        items: merged,
    };
}

/**
 * Plan a marker/section restore transition while preserving disjoint peer edits.
 * Returns null if live or snapshot state is invalid, or if any entity touched by
 * the transition has diverged or collided.
 */
export function planMarkerStateRestoreTransition(input: {
    capturedMarkerState: MarkerStoreState | null;
    expectedMarkerSnapshot: unknown;
    replacementMarkerSnapshot: unknown;
}): PlannedMarkerStateRestoreTransition | null {
    if (!input.capturedMarkerState) {
        return null;
    }

    const capturedMarkerSnapshot = timeOperationStateCodec.encodeMarkerState(input.capturedMarkerState);
    if (!capturedMarkerSnapshot) {
        return null;
    }

    const expectedMarkerState = timeOperationStateCodec.decodeMarkerState(input.expectedMarkerSnapshot);
    const replacementTemplate = timeOperationStateCodec.decodeMarkerState(input.replacementMarkerSnapshot);
    if (!expectedMarkerState || !replacementTemplate) {
        return null;
    }

    const markersTransition = planEntityListTransition(
        input.capturedMarkerState.markers,
        expectedMarkerState.markers,
        replacementTemplate.markers
    );
    const sectionsTransition = planEntityListTransition(
        input.capturedMarkerState.sections,
        expectedMarkerState.sections,
        replacementTemplate.sections
    );
    if (!markersTransition || !sectionsTransition) {
        return null;
    }

    if (!markersTransition.hasChanges && !sectionsTransition.hasChanges) {
        return {
            capturedMarkerState: input.capturedMarkerState,
            capturedMarkerSnapshot,
            replacementMarkerState: input.capturedMarkerState,
            replacementMarkerSnapshot: capturedMarkerSnapshot,
            markerHasChanges: false,
        };
    }

    const replacementMarkerState: MarkerStoreState = {
        markers: markersTransition.items,
        sections: sectionsTransition.items,
    };
    const replacementMarkerSnapshot = timeOperationStateCodec.encodeMarkerState(replacementMarkerState);
    if (!replacementMarkerSnapshot) {
        return null;
    }

    return {
        capturedMarkerState: input.capturedMarkerState,
        capturedMarkerSnapshot,
        replacementMarkerState,
        replacementMarkerSnapshot,
        markerHasChanges: true,
    };
}
