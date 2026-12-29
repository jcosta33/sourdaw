import { createStore } from '#/infra/store/createStore';
import { type ReadableStore } from '#/infra/store/types';

const undo_navigation_revision_store = createStore<number>({ initialData: 0 });

/**
 * Monotonic revision advanced before undo/redo replays write project truth and
 * when their history transition publishes. A consumer holding an uncommitted
 * preview compares it to discard a preview that predates the navigation.
 */
export const undoNavigationRevisionStore: ReadableStore<number> = {
    get value() {
        return undo_navigation_revision_store.value;
    },
    subscribe: (callback) => undo_navigation_revision_store.subscribe(callback),
    subscribeReact: (listener) => undo_navigation_revision_store.subscribeReact(listener),
    getSnapshot: () => undo_navigation_revision_store.getSnapshot(),
};

export function advanceUndoNavigationRevision(): void {
    undo_navigation_revision_store.set((undo_navigation_revision_store.value ?? 0) + 1);
}
