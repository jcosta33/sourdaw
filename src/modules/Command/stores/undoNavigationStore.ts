import { createStore } from '#/infra/store/createStore';
import { type ReadableStore } from '#/infra/store/types';

export type UndoNavigationState = {
    /** Count of history replay transactions that committed a project write. */
    readonly revision: number;
    /** History replay transactions that are currently in flight. */
    readonly active: number;
};

const undo_navigation_store = createStore<UndoNavigationState>({ initialData: { revision: 0, active: 0 } });

/**
 * History replay state a preview consumer compares against. The revision
 * advances when a replay is known to have written project truth; a legacy
 * callback without a transaction has no write signal and treats an applied
 * callback as that signal. While an attempt is active its outcome is unknown,
 * so a consumer must defer the decision rather than discard a preview that may
 * still survive.
 */
export const undoNavigationStore: ReadableStore<UndoNavigationState> = {
    get value() {
        return undo_navigation_store.value;
    },
    subscribe: (callback) => undo_navigation_store.subscribe(callback),
    subscribeReact: (listener) => undo_navigation_store.subscribeReact(listener),
    getSnapshot: () => undo_navigation_store.getSnapshot(),
};

function currentState(): UndoNavigationState {
    return undo_navigation_store.value ?? { revision: 0, active: 0 };
}

/** Marks one history replay as in flight until the returned callback runs. */
export function beginUndoNavigation(): () => void {
    const state = currentState();
    undo_navigation_store.set({ ...state, active: state.active + 1 });
    let ended = false;
    return () => {
        if (ended) {
            return;
        }
        ended = true;
        const next = currentState();
        undo_navigation_store.set({ ...next, active: Math.max(0, next.active - 1) });
    };
}

/** Records that a history replay transaction committed project truth. */
export function recordUndoNavigationWrite(): void {
    const state = currentState();
    undo_navigation_store.set({ ...state, revision: state.revision + 1 });
}
