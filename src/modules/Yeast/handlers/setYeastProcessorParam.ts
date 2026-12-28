import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';
import { type YeastProcessorInfo } from '../stores/yeastStore';
import {
    CHORD_MEMORY_COMMAND_PARAMS,
    GROOVE_AMOUNT_PARAM,
    setYeastProcessorParam,
} from '../useCases/setYeastProcessorParam';

import { admitsBatchYeastEdit } from './admitsBatchYeastEdit';
import {
    bindFreshRackDevice,
    editsSameRack,
    findRackProcessor,
    resolveAddRack,
    resolveDescribedProcessorRack,
    resolveProcessorRack,
    resolveNoopProcessorRack,
    withRackDevice,
} from './rackState';
import { isSetYeastProcessorParamSessionEntry } from './yeastSessionEntryValidators';

type ParamAction = Extract<AppAction, { type: 'setYeastProcessorParam' }>;

function isGrooveAmount(processor: YeastProcessorInfo, paramId: string): boolean {
    return processor.type === 'groove' && paramId === GROOVE_AMOUNT_PARAM;
}

function isChordMemoryCommand(processor: YeastProcessorInfo, paramId: string): boolean {
    return processor.type === 'chordMemory' && CHORD_MEMORY_COMMAND_PARAMS.has(paramId);
}

function liveParamValue(processor: YeastProcessorInfo, paramId: string): number | undefined {
    return processor.params?.[paramId];
}

type AddProcessorAction = Extract<AppAction, { type: 'addYeastProcessor' }>;

function addedProcessorSnapshot(action: AddProcessorAction): YeastProcessorInfo {
    if (action.payload.restore) {
        return action.payload.restore.processor;
    }
    return {
        id: action.payload.processorId,
        type: action.payload.type,
        name: action.payload.name,
        bypassed: false,
        params: createInitialYeastProcessorParams(action.payload.type),
    };
}

function addsSameRackProcessor(
    current: ParamAction,
    action: AddProcessorAction,
    context: HandlerValidationContext
): boolean {
    if (action.payload.processorId !== current.payload.processorId) {
        return false;
    }
    const currentRack = resolveAddRack(current.payload, context);
    const addRack = resolveAddRack(action.payload, context);
    return currentRack !== null && addRack !== null && currentRack.deviceId === addRack.deviceId;
}

function projectProcessorAction(
    processor: YeastProcessorInfo | undefined,
    action: AppAction,
    current: ParamAction,
    context: HandlerValidationContext
): YeastProcessorInfo | undefined {
    if (action.type === 'addYeastProcessor') {
        if (!addsSameRackProcessor(current, action, context)) {
            return processor;
        }
        return addedProcessorSnapshot(action);
    }
    if (action.type === 'removeYeastProcessor') {
        if (action.payload.processorId !== current.payload.processorId || !editsSameRack(current, action, context)) {
            return processor;
        }
        return undefined;
    }
    if (action.type !== 'setYeastProcessorParam') {
        return processor;
    }
    if (action.payload.processorId !== current.payload.processorId || !editsSameRack(current, action, context)) {
        return processor;
    }
    if (!processor) {
        return undefined;
    }
    return {
        ...processor,
        params: { ...processor.params, [action.payload.paramId]: action.payload.value },
    };
}

/**
 * The processor as the batch's preceding actions on the same rack leave it.
 * Walks earlier `addYeastProcessor`, `removeYeastProcessor`, and same-processor
 * `setYeastProcessorParam` actions so a guard or inverse reads the sequentially
 * projected processor state, not only the live pre-batch rack.
 */
function plannedProcessor(
    liveProcessor: YeastProcessorInfo | undefined,
    context: HandlerValidationContext,
    current: ParamAction
): YeastProcessorInfo | undefined {
    let processor = liveProcessor;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        processor = projectProcessorAction(processor, action, current, context);
    }
    return processor;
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
        const liveProcessor = findRackProcessor(
            resolveProcessorRack(action.payload, context),
            action.payload.processorId
        );
        const processor = plannedProcessor(liveProcessor, context, action);
        if (!processor) {
            return false;
        }
        // The groove amount is owned by `assignGrooveTemplate`, never by this
        // action — see the contract note on the payload.
        if (
            isGrooveAmount(processor, action.payload.paramId) ||
            isChordMemoryCommand(processor, action.payload.paramId)
        ) {
            return false;
        }
        if (!admitsBatchYeastEdit(action, context)) {
            return false;
        }
        const plannedValue = liveParamValue(processor, action.payload.paramId);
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
        if (isChordMemoryCommand(processor, action.payload.paramId)) {
            return { status: 'no-write' };
        }
        if (!valueMatchesExpected(action.payload.expectedValue, liveParamValue(processor, action.payload.paramId))) {
            return { status: 'conflict' };
        }
        // The use case writes the store before its first await, so the write
        // lands inside the dispatch's storage transaction; the awaited tail
        // only pushes the runtime projection to the worker.
        let grooveChanged: boolean;
        const write = {
            name: action.payload.paramId,
            value: action.payload.value,
        };
        if (context?.executionMode === 'isolated-preview') {
            grooveChanged = await setYeastProcessorParam(rack.deviceId, action.payload.processorId, write, {
                deferRuntime: true,
            });
        } else {
            grooveChanged = await setYeastProcessorParam(rack.deviceId, action.payload.processorId, write);
        }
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
        if (
            isGrooveAmount(processor, action.payload.paramId) ||
            isChordMemoryCommand(processor, action.payload.paramId)
        ) {
            return true;
        }
        return liveParamValue(processor, action.payload.paramId) === action.payload.value;
    },
    canReapplyAfterDivergence: (action) => action.payload.expectedValue !== undefined,
    describe: (action, context) => {
        const rack = resolveDescribedProcessorRack(action.payload, context);
        const liveProcessor = findRackProcessor(rack, action.payload.processorId);
        const processor = context ? plannedProcessor(liveProcessor, context, action) : liveProcessor;
        const previousValue = processor ? liveParamValue(processor, action.payload.paramId) : undefined;
        // Restores the pre-gesture value; no inverse when the parameter was
        // unset before (there is no "clear parameter" action) or when the
        // request rewrote the value it already had.
        let inverseAction: Extract<AppAction, { type: 'setYeastProcessorParam' }> | null = null;
        if (previousValue !== undefined && previousValue !== action.payload.value) {
            inverseAction = {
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
            };
        }
        // Redo runs against the post-undo state, whose value is exactly the
        // pre-execution value read here.
        let redoAction: Extract<AppAction, { type: 'setYeastProcessorParam' }> | undefined;
        if (previousValue !== undefined) {
            redoAction = {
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
            };
        }
        return {
            label: 'Set Yeast parameter',
            inverseAction,
            redoAction,
        };
    },
    materializeCommandArguments: (action, context) => {
        bindFreshRackDevice(action.payload, context);
    },
    materializeCommandArgumentsAt: 'admission',
    validateSessionEntry: isSetYeastProcessorParamSessionEntry,
    undoable: true,
});
