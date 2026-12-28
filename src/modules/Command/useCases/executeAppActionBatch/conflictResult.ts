import { AppActionBlockedError, AppActionConflictError } from '../../errors/AppActionExecutionError';

import type { ExecuteAppActionBatchResult } from './contract';

export function conflictedBatchResult(error: unknown, reason: string): ExecuteAppActionBatchResult {
    const result: ExecuteAppActionBatchResult & { status: 'conflicted' } = {
        status: 'conflicted',
        reason,
        actions: [],
    };
    if (error instanceof AppActionBlockedError) {
        result.blocked = true;
    }
    if (error instanceof AppActionConflictError && error.reported) {
        result.reported = true;
    }
    return result;
}
