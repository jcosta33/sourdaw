import { createExportError } from '../../errors/ExportError';

import { exportCancellationState } from './exportCancellationState';

export type CheckCancelOptions = Readonly<{
    /** Default true: mixdown and stems read the shared export flag. Subgraph freeze/bounce pass false. */
    cancelOnExportFlag?: boolean;
}>;

/**
 * Throws if a cancel was requested. A render that owns an `abortSignal` passes it, so its own stop
 * ends it without the process-wide flag when `cancelOnExportFlag` is false.
 */
export function checkCancel(abortSignal?: AbortSignal, options?: CheckCancelOptions): void {
    const cancelOnExportFlag = options?.cancelOnExportFlag !== false;
    const exportFlagRaised = cancelOnExportFlag && exportCancellationState.cancelFlag;
    if (exportFlagRaised || abortSignal?.aborted === true) {
        throw createExportError('Export cancelled');
    }
}
