import { createHandler } from '#/utils/createHandler';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { type SetlistItemActionSnapshot } from '../../events/setlistAppActions';
import { setlistProjectRevisionStore } from '../../stores/setlistProjectRevisionStore';
import { setlistStore, type SetlistItem } from '../../stores/setlistStore';
import { snapshotSetlistDocument } from '../../useCases/setlist/snapshotSetlistDocument';

function bumpSetlistProjectRevision(): void {
    setlistProjectRevisionStore.set((setlistProjectRevisionStore.value ?? 0) + 1);
}

function resolveUpdatedCursor(
    prevItems: readonly SetlistItem[],
    prevIndex: number,
    nextItems: readonly SetlistItemActionSnapshot[]
): number {
    if (nextItems.length === 0) {
        return 0;
    }

    const currentItem = prevItems[prevIndex];
    if (currentItem) {
        const keptIndex = nextItems.findIndex((item) => item.id === currentItem.id);
        if (keptIndex !== -1) {
            return keptIndex;
        }
    }

    // Current item was removed (or cursor was out of bounds): shift left for any
    // items removed strictly before `prevIndex`, then clamp into the new list.
    const nextIds = new Set(nextItems.map((item) => item.id));
    let removedBeforeCursor = 0;
    const boundedPrev = Math.min(prevIndex, prevItems.length);
    for (let index = 0; index < boundedPrev; index += 1) {
        const item = prevItems[index];
        if (item && !nextIds.has(item.id)) {
            removedBeforeCursor += 1;
        }
    }

    const adjusted = prevIndex - removedBeforeCursor;
    return Math.max(0, Math.min(adjusted, nextItems.length - 1));
}

export const handleSetSetlist = createHandler<'setSetlist'>({
    canReportConflict: true,
    undoable: true,
    execute: (action) => {
        const state = setlistStore.value;
        if (!state) {
            return { status: 'no-write' };
        }

        const currentSnapshot = snapshotSetlistDocument(state);
        if (!jsonValuesEqual(currentSnapshot, action.payload.expected)) {
            return { status: 'conflict' };
        }
        if (jsonValuesEqual(currentSnapshot, action.payload.replacement)) {
            return { status: 'no-write' };
        }

        const currentIndex = resolveUpdatedCursor(state.items, state.currentIndex, action.payload.replacement.items);
        setlistStore.set({
            ...snapshotSetlistDocument(action.payload.replacement),
            currentIndex,
        });

        return {
            status: 'written',
            afterCommit: bumpSetlistProjectRevision,
            afterAmbiguousCommit: bumpSetlistProjectRevision,
        };
    },
    describe: (action) => ({
        label: action.payload.label,
        inverseAction: {
            type: 'setSetlist',
            payload: {
                label: action.payload.label,
                expected: action.payload.replacement,
                replacement: action.payload.expected,
            },
        },
        redoAction: {
            type: 'setSetlist',
            payload: {
                label: action.payload.label,
                expected: action.payload.expected,
                replacement: action.payload.replacement,
            },
        },
    }),
    isNoop: (action) => {
        const state = setlistStore.value;
        if (!state) {
            return true;
        }
        const currentSnapshot = snapshotSetlistDocument(state);
        return (
            jsonValuesEqual(currentSnapshot, action.payload.expected) &&
            jsonValuesEqual(currentSnapshot, action.payload.replacement)
        );
    },
});
