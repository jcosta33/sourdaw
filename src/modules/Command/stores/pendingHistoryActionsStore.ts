import { createStore } from '#/infra/store/createStore';
import { type ReadableStore } from '#/infra/store/types';

type PendingHistoryBatch = { readonly token: symbol; readonly actions: readonly unknown[] };

const pendingBatches: PendingHistoryBatch[] = [];
const pending_actions_store = createStore<readonly unknown[]>({ initialData: [] });

function publishPendingActions(): void {
    pending_actions_store.set(pendingBatches.flatMap((batch) => batch.actions));
}

/**
 * The action, inverse and redo values of batches that are executing but have not yet published
 * their undo entries. A batch runs its handlers before publishing any entry, so a later handler
 * that reconciles derived state must still see what the earlier inverses can restore.
 */
export const pendingHistoryActionsStore: ReadableStore<readonly unknown[]> = {
    get value() {
        return pending_actions_store.value;
    },
    subscribe: (callback) => pending_actions_store.subscribe(callback),
    subscribeReact: (listener) => pending_actions_store.subscribeReact(listener),
    getSnapshot: () => pending_actions_store.getSnapshot(),
};

/** Register a batch's history values and return the idempotent release for its execution's end. */
export function beginPendingHistoryActions(actions: readonly unknown[]): () => void {
    const batch: PendingHistoryBatch = { token: Symbol('pending-history-actions'), actions };
    pendingBatches.push(batch);
    publishPendingActions();
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        const index = pendingBatches.indexOf(batch);
        if (index !== -1) {
            pendingBatches.splice(index, 1);
        }
        publishPendingActions();
    };
}
