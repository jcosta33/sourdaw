import { describeCommandConflict } from '../describeCommandConflict';
import { getCommandHandler } from '../getCommandHandler';
import { recordedHistoryExecutionContext } from '../recordedHistoryExecutionContext';

import type { AppAction, HandlerDescribeResult, HandlerValidationContext } from '#/utils/handlerContract';
import type { CanonicalizedBatchAction, ExecuteAppActionBatchOptions } from './contract';

function uncompensableActionRefusal(input: {
    action: AppAction;
    handler: CanonicalizedBatchAction['handler'];
    description: HandlerDescribeResult | null;
    context: HandlerValidationContext;
    options: ExecuteAppActionBatchOptions;
}): string | null {
    if (input.handler.executionKind === 'runtime' || input.description?.inverseAction) {
        return null;
    }
    if (
        input.handler.isNoop?.(input.action, {
            ...recordedHistoryExecutionContext(input.options.undoEntryIds?.[input.context.actionIndex]),
            actions: input.context.actions,
            actionIndex: input.context.actionIndex,
            signal: input.options.signal,
        })
    ) {
        return null;
    }
    const refusal = input.handler.compensationRefusalReason?.(input.action, input.context);
    if (refusal) {
        return describeCommandConflict(input.action.type, refusal);
    }
    return `Action is not compensable inside an atomic batch: ${input.action.type}`;
}

function compensationGuardRefusal(input: {
    action: AppAction;
    inverseAction: AppAction;
    canonicalActions: readonly AppAction[];
    index: number;
    options: ExecuteAppActionBatchOptions;
}): string | null {
    const inverseHandler = getCommandHandler(input.inverseAction);
    const compensationActions = [...input.canonicalActions.slice(0, input.index + 1), input.inverseAction];
    if (
        !inverseHandler?.validate ||
        inverseHandler.batchRestriction === 'missing-validation' ||
        inverseHandler.canReapplyAfterDivergence?.(input.inverseAction, {
            actions: compensationActions,
            actionIndex: compensationActions.length - 1,
            signal: input.options.signal,
        }) !== true
    ) {
        return `Action compensation is not guarded inside an atomic batch: ${input.action.type}`;
    }
    return null;
}

function compensationRefusal(input: {
    action: AppAction;
    handler: CanonicalizedBatchAction['handler'];
    description: HandlerDescribeResult | null;
    context: HandlerValidationContext;
    canonicalActions: readonly AppAction[];
    canonicalized: CanonicalizedBatchAction;
    index: number;
    options: ExecuteAppActionBatchOptions | undefined;
}): string | null {
    if (!input.options?.requireCompensation) {
        return null;
    }
    const uncompensable = uncompensableActionRefusal({
        action: input.action,
        handler: input.handler,
        description: input.description,
        context: input.context,
        options: input.options,
    });
    if (uncompensable) {
        return uncompensable;
    }
    const inverseAction = input.description?.inverseAction;
    if (!inverseAction) {
        return null;
    }
    return compensationGuardRefusal({
        action: input.action,
        inverseAction,
        canonicalActions: input.canonicalActions,
        index: input.index,
        options: input.options,
    });
}

export { compensationRefusal };
