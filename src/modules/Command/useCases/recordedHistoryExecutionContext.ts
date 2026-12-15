import { type HandlerValidationContext } from '#/utils/handlerContract';

/** Carry replay provenance without changing the context of a fresh command. */
export function recordedHistoryExecutionContext(
    entryIdentity: string | readonly string[] | undefined
): Pick<HandlerValidationContext, 'replaysRecordedHistory'> {
    return entryIdentity === undefined ? {} : { replaysRecordedHistory: true };
}
