import {
    type ActionHandler,
    type AppAction,
    type HandlerDescribeResult,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { recordedHistoryExecutionContext } from './recordedHistoryExecutionContext';

/** Describe an undoable action with the recorded-entry provenance its dispatcher holds. */
export function describeReplayAction(
    handler: ActionHandler,
    action: AppAction,
    undoEntryId: string | undefined,
    recordedRedo: HandlerValidationContext['recordedRedo']
): HandlerDescribeResult {
    if (undoEntryId === undefined && recordedRedo === undefined) {
        return handler.describe(action);
    }
    const context: HandlerValidationContext = {
        actions: [action],
        actionIndex: 0,
        ...recordedHistoryExecutionContext(undoEntryId),
    };
    if (recordedRedo !== undefined) {
        return handler.describe(action, { ...context, recordedRedo });
    }
    return handler.describe(action, context);
}
