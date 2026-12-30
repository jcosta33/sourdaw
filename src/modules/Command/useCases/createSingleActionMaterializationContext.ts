import { type AppAction, type HandlerMaterializationContext } from '#/utils/handlerContract';

import { recordedHistoryExecutionContext } from './recordedHistoryExecutionContext';

export function createSingleActionMaterializationContext({
    action,
    undoEntryId,
    recordedRedo,
    hasCommandEnvelope,
    replaysRecordedAction,
}: {
    action: AppAction;
    hasCommandEnvelope: boolean;
    replaysRecordedAction: boolean;
} & Pick<HandlerMaterializationContext, 'undoEntryId' | 'recordedRedo'>): HandlerMaterializationContext | undefined {
    if (undoEntryId === undefined && recordedRedo === undefined && !hasCommandEnvelope && !replaysRecordedAction) {
        return undefined;
    }

    const context: { -readonly [K in keyof HandlerMaterializationContext]: HandlerMaterializationContext[K] } = {
        actions: [action],
        actionIndex: 0,
        ...recordedHistoryExecutionContext(undoEntryId, recordedRedo),
    };
    if (undoEntryId !== undefined) {
        context.undoEntryId = undoEntryId;
    }
    context.hasCommandEnvelope = hasCommandEnvelope;
    if (replaysRecordedAction) {
        context.replaysRecordedAction = true;
    }
    return context;
}
