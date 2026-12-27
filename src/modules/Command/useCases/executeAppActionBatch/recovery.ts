import { compensateAbortedActions } from '../compensateAbortedActions';
import { rollbackAbortedActions } from '../rollbackAbortedActions';

import type { AutomergeStorageTransactionScope, PreparedBatchAction } from './contract';

export async function recoverAttemptedBatchEffects(input: {
    attemptedActions: readonly PreparedBatchAction[];
    scope: AutomergeStorageTransactionScope;
}): Promise<{ compensationFailure: string | null; rollbackFailure: string | null }> {
    const compensationFailure = await compensateAbortedActions(
        input.attemptedActions.map((prepared) => ({
            actionType: prepared.action.type,
            requiresAbortCompensation: prepared.requiresAbortCompensation,
            inverseAction: prepared.description?.inverseAction,
            commandId: prepared.envelope.commandId,
            groupId: prepared.envelope.groupId,
        })),
        input.scope
    );
    const rollbackFailure = await rollbackAbortedActions(
        input.attemptedActions.map((prepared) => ({
            actionType: prepared.action.type,
            rollback: prepared.afterAbort,
        })),
        input.scope
    );
    return { compensationFailure, rollbackFailure };
}
