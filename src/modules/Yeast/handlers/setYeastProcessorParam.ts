import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type YeastProcessorInfo } from '../stores/yeastStore';
import { GROOVE_AMOUNT_PARAM, setYeastProcessorParam } from '../useCases/setYeastProcessorParam';

import { admitsBatchYeastEdit } from './admitsBatchYeastEdit';
import {
    bindFreshRackDevice,
    editsSameRack,
    findRackProcessor,
    resolveDescribedProcessorRack,
    resolveProcessorRack,
    resolveNoopProcessorRack,
    withRackDevice,
} from './rackState';

type ParamAction = Extract<AppAction, { type: 'setYeastProcessorParam' }>;

function isGrooveAmount(processor: YeastProcessorInfo, paramId: string): boolean {
    return processor.type === 'groove' && paramId === GROOVE_AMOUNT_PARAM;
}

function liveParamValue(processor: YeastProcessorInfo, paramId: string): number | undefined {
    return processor.params?.[paramId];
}

/**
 * The parameter value as the batch's preceding same-key actions on the same
 * rack leave it. A coalesced gesture replays its inverses as one batch, so a
 * guard must read the sequentially projected value, not the live pre-batch one
 * — the same projection prior siblings force out of `selectTake`.
 */
function plannedParamValue(
    liveValue: number | undefined,
    context: HandlerValidationContext,
    current: ParamAction
): number | undefined {
    let value = liveValue;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (action.type !== 'setYeastProcessorParam') {
            continue;
        }
        if (
            action.payload.processorId !== current.payload.processorId ||
            action.payload.paramId !== current.payload.paramId ||
            !editsSameRack(current, action, context)
        ) {
            continue;
        }
        value = action.payload.value;
    }
    return value;
}

/** `undefined` carries no assertion — fresh user intent may write over any
 *  current value; a number expects itself. */
function valueMatchesExpected(expectedValue: number | undefined, currentValue: number | undefined): boolean {
    return expectedValue === undefined || expectedValue === currentValue;
}

export const handleSetYeastProcessorParam = createHandler<'setYeastProcessorParam'>({
    // Conflicts when the live parameter no longer matches `expectedValue`, or
    // the processor vanished. Per-key only: a peer editing another parameter of
    // this processor, or another processor entirely, never blocks the undo
    // (#2111). Proven by the `canReportConflict` registry honesty spec; undo
    // step-over (#2881) relies on it.
    canReportConflict: true,
    validate: (action, context) => {
        const processor = findRackProcessor(resolveProcessorRack(action.payload, context), action.payload.processorId);
        if (!processor) {
            return false;
        }
        // The groove amount is owned by `assignGrooveTemplate`, never by this
        // action — see the contract note on the payload.
        if (isGrooveAmount(processor, action.payload.paramId)) {
            return false;
        }
        if (!admitsBatchYeastEdit(action, context)) {
            return false;
        }
        const plannedValue = plannedParamValue(liveParamValue(processor, action.payload.paramId), context, action);
        // A batch's grouped undo restores the value the edit replaces, which a parameter the processor never held lacks.
        if (context.actions.length > 1 && plannedValue === undefined) {
            return false;
        }
        return valueMatchesExpected(action.payload.expectedValue, plannedValue);
    },
    execute: async (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        if (!rack || !processor) {
            return { status: 'conflict' };
        }
        if (isGrooveAmount(processor, action.payload.paramId)) {
            // Delegated at the call sites: the panel settles the groove-amount
            // knob straight into `assignGrooveTemplate`. Refusing as no-write
            // keeps any other dispatcher from double-recording the gesture.
            return { status: 'no-write' };
        }
        if (!valueMatchesExpected(action.payload.expectedValue, liveParamValue(processor, action.payload.paramId))) {
            return { status: 'conflict' };
        }
        // The use case writes the store before its first await, so the write
        // lands inside the dispatch's storage transaction; the awaited tail
        // only pushes the runtime projection to the worker.
        const grooveChanged =
            context?.executionMode === 'isolated-preview'
                ? await setYeastProcessorParam(
                      rack.deviceId,
                      action.payload.processorId,
                      {
                          name: action.payload.paramId,
                          value: action.payload.value,
                      },
                      false,
                      { deferRuntime: true }
                  )
                : await setYeastProcessorParam(rack.deviceId, action.payload.processorId, {
                      name: action.payload.paramId,
                      value: action.payload.value,
                  });
        if (!grooveChanged) {
            return { status: 'written' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    isNoop: (action, context) => {
        const processor = findRackProcessor(
            resolveNoopProcessorRack(action.payload, context),
            action.payload.processorId
        );
        if (!processor) {
            return false;
        }
        if (isGrooveAmount(processor, action.payload.paramId)) {
            return true;
        }
        return liveParamValue(processor, action.payload.paramId) === action.payload.value;
    },
    canReapplyAfterDivergence: (action) => action.payload.expectedValue !== undefined,
    describe: (action, context) => {
        const rack = resolveDescribedProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        const liveValue = processor ? liveParamValue(processor, action.payload.paramId) : undefined;
        const previousValue = context ? plannedParamValue(liveValue, context, action) : liveValue;
        return {
            label: 'Set Yeast parameter',
            // Restores the pre-gesture value; no inverse when the parameter was
            // unset before (there is no "clear parameter" action) or when the
            // request rewrote the value it already had.
            inverseAction:
                previousValue === undefined || previousValue === action.payload.value
                    ? null
                    : {
                          type: 'setYeastProcessorParam',
                          payload: withRackDevice(
                              {
                                  processorId: action.payload.processorId,
                                  paramId: action.payload.paramId,
                                  value: previousValue,
                                  expectedValue: action.payload.value,
                              },
                              rack
                          ),
                      },
            // Redo runs against the post-undo state, whose value is exactly the
            // pre-execution value read here.
            redoAction:
                previousValue === undefined
                    ? undefined
                    : {
                          type: 'setYeastProcessorParam',
                          payload: withRackDevice(
                              {
                                  processorId: action.payload.processorId,
                                  paramId: action.payload.paramId,
                                  value: action.payload.value,
                                  expectedValue: previousValue,
                              },
                              rack
                          ),
                      },
        };
    },
    materializeCommandArguments: (action, context) => {
        bindFreshRackDevice(action.payload, context);
    },
    materializeCommandArgumentsAt: 'admission',
    undoable: true,
});
