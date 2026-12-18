import { type HandlerExecutionResult } from '#/utils/handlerContract';

export function toHandlerExecutionResult(didWrite: boolean): HandlerExecutionResult {
    if (!didWrite) {
        return { status: 'no-write' };
    }

    return { status: 'written' };
}

export function toGuardedHandlerExecutionResult(
    didWrite: boolean,
    options: { readonly guarded: boolean }
): HandlerExecutionResult {
    if (!didWrite && options.guarded) {
        return { status: 'conflict' };
    }

    return toHandlerExecutionResult(didWrite);
}
