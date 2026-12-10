import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { recordedHistoryExecutionContext } from './recordedHistoryExecutionContext';

/**
 * The context a handler's `validate` reads for the action at `actionIndex` of `actions`. A single dispatch
 * passes itself as a one-action batch, so a validator that reads its neighbours decides it exactly as it
 * would a singleton batch. Only a replay of recorded history passes the entry identities it replays.
 */
export function createHandlerValidationContext(
    actions: readonly AppAction[],
    actionIndex: number,
    signal: AbortSignal | undefined,
    replayedEntryIdentity: string | readonly string[] | undefined
): HandlerValidationContext {
    return { actions, actionIndex, signal, ...recordedHistoryExecutionContext(replayedEntryIdentity) };
}
