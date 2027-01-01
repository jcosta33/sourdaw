import { type runWithAutomergeStorageTransaction } from '#/infra/store/storage/createAutomergeStorage';

import { type AbortCompensation, compensateAbortedActions } from './compensateAbortedActions';
import { rollbackAbortedActions } from './rollbackAbortedActions';

export type AttemptedAction = {
    readonly actionType: string;
    readonly rollback: (() => void | Promise<void>) | null;
    /** Read when the action aborts: a handler assigns its inverse while it executes. */
    readonly readCompensation: () => AbortCompensation;
};

export type AbortFailures = {
    readonly compensation: string | null;
    readonly rollback: string | null;
};

/**
 * Undoes what the handler changed outside the document, inside the still-open
 * transaction, and aborts it. Compensation, then rollback, then abort, in the
 * batch's order: both read the state the action left, and an aborted transaction
 * refuses re-entry. Returns their failures, which the caller reports in place of
 * the abort's own cause.
 */
export async function compensateRollbackAndAbort(
    transaction: Pick<ReturnType<typeof runWithAutomergeStorageTransaction>, 'abort' | 'scope'>,
    attempted: AttemptedAction
): Promise<AbortFailures> {
    const compensation = await compensateAbortedActions([attempted.readCompensation()], transaction.scope);
    const rollback = await rollbackAbortedActions([attempted], transaction.scope);
    transaction.abort();
    return { compensation, rollback };
}
