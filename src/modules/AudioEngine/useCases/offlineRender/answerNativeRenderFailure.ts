import { createExportError } from '../../errors/ExportError';
import { isNativeOfflineRenderCancelled } from '../../repositories/nativeGraph/isNativeOfflineRenderCancelled';

import { checkCancel, type CheckCancelOptions } from './checkCancel';

/**
 * What a failed native render throws: the export's own `Export cancelled` when
 * this export's cancel stopped it — the flag (when read) or signal `checkCancel`
 * reads, or the native side's own cancelled refusal — and the failure otherwise.
 */
function nativeRenderFailure(
    error: unknown,
    abortSignal: AbortSignal | undefined,
    cancelOptions?: CheckCancelOptions
): unknown {
    checkCancel(abortSignal, cancelOptions);
    return isNativeOfflineRenderCancelled(error) ? createExportError('Export cancelled', error) : error;
}

/**
 * The answer to a failed native render. Every failure throws through
 * {@link nativeRenderFailure}: the backend sends every head-printing render
 * through the sectioned render (and retries a direct one-shot head refusal), so
 * a head refusal that still reaches here is not a reason to fall back to
 * another renderer.
 */
export function answerNativeRenderFailure(
    error: unknown,
    abortSignal: AbortSignal | undefined,
    cancelOptions?: CheckCancelOptions
): never {
    throw nativeRenderFailure(error, abortSignal, cancelOptions);
}
