import { type AppAction, type HandlerMaterializationContext } from '#/utils/handlerContract';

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

    return {
        actions: [action],
        actionIndex: 0,
        ...(undoEntryId !== undefined ? { undoEntryId } : {}),
        ...(recordedRedo !== undefined ? { recordedRedo } : {}),
        hasCommandEnvelope,
        ...(replaysRecordedAction ? { replaysRecordedAction: true } : {}),
    };
}
