import { type HandlerValidationContext } from '#/utils/handlerContract';

/** Carry replay provenance without changing the context of a fresh command. */
export function recordedHistoryExecutionContext(
    entryIdentity: string | readonly string[] | undefined,
    recordedRedo?: HandlerValidationContext['recordedRedo']
): Pick<HandlerValidationContext, 'replaysRecordedHistory' | 'recordedRedo'> {
    if (entryIdentity === undefined) {
        return recordedRedo === undefined ? {} : { recordedRedo };
    }
    if (recordedRedo === undefined) {
        return { replaysRecordedHistory: true };
    }
    return { replaysRecordedHistory: true, recordedRedo };
}
