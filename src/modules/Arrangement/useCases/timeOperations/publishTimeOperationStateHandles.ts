import { batchStoreUpdates } from '#/infra/store/createStore';

import { type PreparedHandle } from './preparedHandle';
import { UnrecoveredTimeOperationStateError } from './unrecoveredTimeOperationStateError';

function compensateAppliedHandles(applied: readonly PreparedHandle[]): unknown[] {
    const failures: unknown[] = [];
    for (let index = applied.length - 1; index >= 0; index -= 1) {
        const handle = applied[index];
        if (!handle) {
            continue;
        }
        try {
            if (!handle.revert()) {
                failures.push(new Error(`${handle.name} compensation returned false`));
            }
        } catch (error) {
            if (error instanceof UnrecoveredTimeOperationStateError) {
                failures.push(error.originalFailure, ...error.compensationFailures);
            } else {
                failures.push(error);
            }
        }
    }
    return failures;
}

function collectFailedHandleRecoveryFailures(handle: PreparedHandle): unknown[] {
    try {
        return handle.recoverAfterFailedApply();
    } catch (error) {
        return [error];
    }
}

export function publishTimeOperationStateHandles(
    handles: readonly PreparedHandle[],
    preflight: () => boolean
): boolean {
    return batchStoreUpdates(() => {
        if (!preflight()) {
            return false;
        }
        const applied: PreparedHandle[] = [];
        for (const handle of handles) {
            let appliedSuccessfully: boolean;
            try {
                appliedSuccessfully = handle.apply();
            } catch (error) {
                const compensationFailures = [
                    ...collectFailedHandleRecoveryFailures(handle),
                    ...compensateAppliedHandles(applied),
                ];
                if (error instanceof UnrecoveredTimeOperationStateError) {
                    if (compensationFailures.length === 0) {
                        throw error;
                    }
                    throw new UnrecoveredTimeOperationStateError(error.originalFailure, [
                        ...error.compensationFailures,
                        ...compensationFailures,
                    ]);
                }
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredTimeOperationStateError(error, compensationFailures);
                }
                throw error;
            }

            if (!appliedSuccessfully) {
                const failure = new Error(`${handle.name} publication returned false`);
                const compensationFailures = [
                    ...collectFailedHandleRecoveryFailures(handle),
                    ...compensateAppliedHandles(applied),
                ];
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredTimeOperationStateError(failure, compensationFailures);
                }
                return false;
            }
            applied.push(handle);
        }
        return true;
    });
}
