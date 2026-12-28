import { undoHistoryStore } from '#/modules/Command/stores';
import { pruneUnreachableYeastRacks } from '#/modules/Yeast/useCases';

/**
 * Retire unreachable Yeast racks whenever the undo/redo history changes.
 *
 * A removed device's rack must survive while an undo or redo entry can restore the device, so
 * removal alone cannot prune it. The history is what makes a rack unreachable: an entry leaving
 * the stacks (a new edit discarding redo, a branch or arrangement switch clearing history, the
 * session mirror dropping older entries at load) ends the last way back to its device.
 *
 * The sweep waits one microtask so a store notification raised inside a batch or an action sees
 * the document, track and arrangement projections already settled. It is idempotent: with every
 * stored rack reachable it writes nothing.
 */
export function initYeastRackReachability(): () => void {
    let subscribed = true;
    let sweepScheduled = false;
    const unsubscribe = undoHistoryStore.subscribe(() => {
        if (sweepScheduled) {
            return;
        }
        sweepScheduled = true;
        queueMicrotask(() => {
            sweepScheduled = false;
            if (!subscribed) {
                return;
            }
            pruneUnreachableYeastRacks();
        });
    });
    return () => {
        subscribed = false;
        unsubscribe();
    };
}
