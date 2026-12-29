import { logger } from '#/infra/logger/appLogger';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { waitForBranchTransitionSettlement } from '#/modules/CrdtDocument/useCases';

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
 * stored rack reachable it writes nothing. A branch transition replaces the root before its store
 * projections and can roll back after clearing undo history, so a sweep waits for the transition
 * to settle before deciding which racks the current document can no longer reach.
 */
export function initYeastRackReachability(): () => void {
    let subscribed = true;
    let sweepScheduled = false;
    const sweep = async (): Promise<void> => {
        if (!subscribed) {
            return;
        }
        const settlement = waitForBranchTransitionSettlement();
        if (settlement !== null) {
            await settlement;
            scheduleSweep();
            return;
        }
        try {
            await executeAppAction({ type: 'pruneUnreachableYeastRacks' }, { skipMacroRecording: true });
        } catch (error) {
            logger.error(new Error('Yeast rack reachability sweep failed', { cause: error }));
        }
    };
    const scheduleSweep = (): void => {
        if (sweepScheduled || !subscribed) {
            return;
        }
        sweepScheduled = true;
        queueMicrotask(() => {
            sweepScheduled = false;
            void sweep();
        });
    };
    const unsubscribe = undoHistoryStore.subscribe(() => {
        scheduleSweep();
    });
    return () => {
        subscribed = false;
        unsubscribe();
    };
}
