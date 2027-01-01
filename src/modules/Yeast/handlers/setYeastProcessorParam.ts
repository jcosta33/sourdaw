import { trackStore } from '#/modules/Arrangement/stores';
import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { isProcessorScalarValue, isProcessorScalarWriteEffective } from '../models/ProcessorScalarControls';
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
    replaysRecordedHistory,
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
    if (action.payload.deleteParameter) {
        const { [action.payload.paramId]: _deleted, ...params } = processor.params ?? {};
        return { ...processor, params };
    }
    return { ...processor, params: { ...processor.params, [action.payload.paramId]: action.payload.value } };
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

/** The old value-only guard remains valid for legacy actions. */
function valueMatchesExpected(payload: ParamAction['payload'], currentValue: number | undefined): boolean {
    if (payload.expectedValuePresent !== undefined && payload.expectedValuePresent !== (currentValue !== undefined)) {
        return false;
    }
    return payload.expectedValue === undefined || payload.expectedValue === currentValue;
}

function hasGuardedScalarIdentity(payload: ParamAction['payload']): boolean {
    const { deviceId, processorId } = payload;
    return (
        Boolean(deviceId?.trim()) &&
        !deviceId?.startsWith('$') &&
        Boolean(processorId.trim()) &&
        !processorId.startsWith('$')
    );
}

function hasValidPresenceGuard(payload: ParamAction['payload']): boolean {
    const { expectedValuePresent, expectedValue, deleteParameter } = payload;
    if (!hasGuardedScalarIdentity(payload) || expectedValuePresent === undefined) {
        return false;
    }
    if (expectedValuePresent !== (expectedValue !== undefined)) {
        return false;
    }
    return !deleteParameter || (expectedValuePresent && expectedValue !== undefined);
}

function admitsGuardedScalar(
    action: ParamAction,
    processor: YeastProcessorInfo,
    currentValue: number | undefined,
    context: Pick<HandlerValidationContext, 'replaysRecordedHistory' | 'recordedRedo'> | undefined
): boolean {
    const { paramId, value, expectedValuePresent, deleteParameter } = action.payload;
    if (expectedValuePresent === undefined && deleteParameter === undefined) {
        return true;
    }
    if (!hasValidPresenceGuard(action.payload)) {
        return false;
    }
    if (
        (deleteParameter || !replaysRecordedHistory(context)) &&
        !isProcessorScalarWriteEffective(processor.type, paramId, processor.params)
    ) {
        return false;
    }
    if (!isProcessorScalarValue(processor.type, paramId, value)) {
        return false;
    }
    if (currentValue !== undefined && !isProcessorScalarValue(processor.type, paramId, currentValue)) {
        return false;
    }
    return true;
}

function hasGuardedTarget(action: ParamAction, rack: ReturnType<typeof resolveProcessorRack>): boolean {
    if (action.payload.expectedValuePresent === undefined && action.payload.deleteParameter === undefined) {
        return true;
    }
    const deviceId = action.payload.deviceId;
    if (!deviceId || !rack) {
        return false;
    }
    const owners = (trackStore.value?.tracks ?? []).flatMap((track) =>
        track.devices.filter((device) => device.id === deviceId).map((device) => ({ track, device }))
    );
    return (
        owners.length === 1 &&
        owners[0]?.device.type === 'yeast' &&
        owners[0].track.frozen !== true &&
        rack.state.processors.filter((processor) => processor.id === action.payload.processorId).length === 1
    );
}

function describeGuardedScalar(
    action: ParamAction,
    previousValue: number | undefined,
    rack: ReturnType<typeof resolveDescribedProcessorRack>
) {
    const wasPresent = previousValue !== undefined;
    const deletes = action.payload.deleteParameter === true;
    let inverseAction: ParamAction | null = null;
    if (wasPresent !== !deletes || (wasPresent && !deletes && previousValue !== action.payload.value)) {
        const inversePayload: ParamAction['payload'] = {
            processorId: action.payload.processorId,
            paramId: action.payload.paramId,
            value: previousValue ?? action.payload.value,
            expectedValuePresent: !deletes,
        };
        if (!deletes) {
            inversePayload.expectedValue = action.payload.value;
        }
        if (!wasPresent) {
            inversePayload.deleteParameter = true;
        }
        inverseAction = { type: 'setYeastProcessorParam', payload: withRackDevice(inversePayload, rack) };
    }
    const redoPayload: ParamAction['payload'] = {
        processorId: action.payload.processorId,
        paramId: action.payload.paramId,
        value: action.payload.value,
        expectedValuePresent: wasPresent,
    };
    if (previousValue !== undefined) {
        redoPayload.expectedValue = previousValue;
    }
    if (deletes) {
        redoPayload.deleteParameter = true;
    }
    const redoAction: ParamAction = { type: 'setYeastProcessorParam', payload: withRackDevice(redoPayload, rack) };
    return { label: 'Set Yeast parameter', inverseAction, redoAction };
}

export const handleSetYeastProcessorParam = createHandler<'setYeastProcessorParam'>({
    // Conflicts when the live parameter no longer matches `expectedValue`, or
    // the processor vanished. Per-key only: a peer editing another parameter of
    // this processor, or another processor entirely, never blocks the undo
    // (#2111), except when deleting a Humanizer control would lose its order
    // relative to a coupled preset or manual control. Undo
    // step-over (#2881) relies on it.
    canReportConflict: true,
    validate: (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        if (!hasGuardedTarget(action, rack)) {
            return false;
        }
        const liveProcessor = findRackProcessor(rack, action.payload.processorId);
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
        // Legacy value-only batches have no inverse for a parameter the processor never held.
        if (
            context.actions.length > 1 &&
            plannedValue === undefined &&
            action.payload.expectedValuePresent === undefined
        ) {
            return false;
        }
        return (
            admitsGuardedScalar(action, processor, plannedValue, context) &&
            valueMatchesExpected(action.payload, plannedValue)
        );
    },
    execute: async (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        if (!rack || !processor || !hasGuardedTarget(action, rack)) {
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
        const currentValue = liveParamValue(processor, action.payload.paramId);
        if (
            !admitsGuardedScalar(action, processor, currentValue, context) ||
            !valueMatchesExpected(action.payload, currentValue)
        ) {
            return { status: 'conflict' };
        }
        // The use case writes the store before its first await, so the write
        // lands inside the dispatch's storage transaction; the awaited tail
        // only pushes the runtime projection to the worker.
        let grooveChanged: boolean;
        const write = {
            name: action.payload.paramId,
            value: action.payload.value,
            deleteParameter: action.payload.deleteParameter,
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
        const rack = resolveNoopProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        if (!hasGuardedTarget(action, rack) || !processor) {
            return false;
        }
        if (
            isGrooveAmount(processor, action.payload.paramId) ||
            isChordMemoryCommand(processor, action.payload.paramId)
        ) {
            return action.payload.expectedValuePresent === undefined && action.payload.deleteParameter === undefined;
        }
        const currentValue = liveParamValue(processor, action.payload.paramId);
        if (
            (action.payload.expectedValuePresent !== undefined || action.payload.deleteParameter !== undefined) &&
            (!admitsGuardedScalar(action, processor, currentValue, context) ||
                !valueMatchesExpected(action.payload, currentValue))
        ) {
            return false;
        }
        return action.payload.deleteParameter ? currentValue === undefined : currentValue === action.payload.value;
    },
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedValuePresent !== undefined || action.payload.expectedValue !== undefined,
    describe: (action, context) => {
        const rack = resolveDescribedProcessorRack(action.payload, context);
        const liveProcessor = findRackProcessor(rack, action.payload.processorId);
        const processor = context ? plannedProcessor(liveProcessor, context, action) : liveProcessor;
        const previousValue = processor ? liveParamValue(processor, action.payload.paramId) : undefined;
        if (action.payload.expectedValuePresent !== undefined) {
            return describeGuardedScalar(action, previousValue, rack);
        }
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
