import { actionHistoryStore } from '#/modules/CrdtDocument/stores';

import { AppActionCommittedError, AppActionConflictError } from '../errors/AppActionExecutionError';
import {
    claimActionReplayCapability,
    completeActionReplayMarkReconciliation,
    consumeActionReplayClaim,
    getActionReplayMarkReconciliation,
    isActionReplayClaimCurrent,
    restoreActionReplayCapability,
    retainActionReplayMarkReconciliation,
} from '../stores/actionReplayCapabilities';
import { discardRedoFuture } from '../stores/undoStore';

import { actionHistoryMetadataPort } from './actionHistoryMetadataPort';
import { executeAppAction } from './executeAppAction';
import { runUndoRedoExclusive } from './undoRedo';
import { runPreparedUndoReplay } from './undoReplayPreparationPort';

type ActionReplayClaim = NonNullable<ReturnType<typeof claimActionReplayCapability>>;

type MarkCommittedReplayInput = {
    entryId: string;
    claim: ActionReplayClaim;
};

function markCommittedReplay({ entryId, claim }: MarkCommittedReplayInput): 'marked' | 'unavailable' {
    if (!isActionReplayClaimCurrent({ entryId, claim })) {
        return 'unavailable';
    }

    try {
        const outcome = actionHistoryMetadataPort.markReverted({
            entryId,
            expectedFingerprint: claim.metadataFingerprint,
        });
        if (outcome.status === 'unavailable') {
            consumeActionReplayClaim({ entryId, claim });
            return 'unavailable';
        }
    } catch (error) {
        retainActionReplayMarkReconciliation({ entryId, claim });
        throw error;
    }

    consumeActionReplayClaim({ entryId, claim });
    return 'marked';
}

type RetryActionReplayMarkInput = {
    entryId: string;
    claim: ActionReplayClaim;
};

function retryActionReplayMark({ entryId, claim }: RetryActionReplayMarkInput): boolean {
    const outcome = actionHistoryMetadataPort.markReverted({
        entryId,
        expectedFingerprint: claim.metadataFingerprint,
    });
    completeActionReplayMarkReconciliation(entryId);
    return outcome.status === 'marked';
}

type RevertActionOutput = Promise<
    | { status: 'executed' }
    | { status: 'executed-unmarked' }
    | { status: 'reconciled' }
    | { status: 'unavailable' }
    | { status: 'conflict' }
>;

/**
 * Reverts one history entry out of order through its retained inverse. Runs in the same queue
 * as undo and redo, so neither can read the stacks while the inverse is in flight.
 */
export function revertAction(entryId: string): RevertActionOutput {
    return runUndoRedoExclusive(() => revertActionImpl(entryId));
}

async function revertActionImpl(entryId: string): RevertActionOutput {
    const entry = actionHistoryStore.value?.entries.find((history_entry) => history_entry.id === entryId);
    if (!entry) {
        return { status: 'unavailable' };
    }

    if (entry.reverted) {
        completeActionReplayMarkReconciliation(entryId);
        return { status: 'unavailable' };
    }

    const reconciliation_claim = getActionReplayMarkReconciliation({ entryId, metadata: entry });
    if (reconciliation_claim) {
        return retryActionReplayMark({ entryId, claim: reconciliation_claim })
            ? { status: 'reconciled' }
            : { status: 'unavailable' };
    }

    const claim = claimActionReplayCapability({ entryId, metadata: entry });
    if (!claim) {
        return { status: 'unavailable' };
    }

    // A landed inverse is a new edit: a redo would replay its forward over a state the revert
    // changed, so a write discards the redo future, as any new edit does. An inverse that finds
    // nothing to change writes nothing and leaves the redo future valid.
    try {
        await runPreparedUndoReplay({ actions: [claim.inverseAction] }, () =>
            executeAppAction(claim.inverseAction, {
                undoEntryId: entryId,
                replaysRecordedAction: true,
                source: entry.source,
                groupLabel: `Reverted: ${entry.label}`,
                onCommitted: discardRedoFuture,
                forwardOrigin: 'revert',
            })
        );
    } catch (error) {
        if (error instanceof AppActionConflictError) {
            restoreActionReplayCapability({ entryId, claim });
            return { status: 'conflict' };
        }
        if (error instanceof AppActionCommittedError) {
            // Raised only once the write reached the document, sometimes before `onCommitted` ran.
            discardRedoFuture();
            let mark_outcome: 'marked' | 'unavailable';
            try {
                mark_outcome = markCommittedReplay({ entryId, claim });
            } catch (mark_error) {
                throw new AggregateError(
                    [error, mark_error],
                    `Action replay committed but metadata reconciliation failed: ${entryId}`,
                    { cause: mark_error }
                );
            }
            if (mark_outcome === 'unavailable') {
                return { status: 'executed-unmarked' };
            }
            throw error;
        }

        restoreActionReplayCapability({ entryId, claim });
        throw error;
    }

    const mark_outcome = markCommittedReplay({ entryId, claim });
    return mark_outcome === 'marked' ? { status: 'executed' } : { status: 'executed-unmarked' };
}
