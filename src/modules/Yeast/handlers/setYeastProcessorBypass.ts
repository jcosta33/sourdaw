import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { setYeastProcessorBypass } from '../useCases/setYeastProcessorBypass';

import { admitsBatchYeastEdit } from './admitsBatchYeastEdit';
import { projectBatchYeastProcessor } from './projectBatchYeastProcessor';
import {
    bindFreshRackDevice,
    editsSameRack,
    findRackProcessor,
    resolveDescribedProcessorRack,
    resolveProcessorRack,
    resolveNoopProcessorRack,
    withRackDevice,
} from './rackState';
import { isSetYeastProcessorBypassSessionEntry } from './yeastSessionEntryValidators';

type BypassAction = Extract<AppAction, { type: 'setYeastProcessorBypass' }>;

/** The bypass state as the batch's preceding actions on the same processor of the same rack leave it. */
function plannedBypassed(liveBypassed: boolean, context: HandlerValidationContext, current: BypassAction): boolean {
    let bypassed = liveBypassed;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (
            action.type === 'setYeastProcessorBypass' &&
            action.payload.processorId === current.payload.processorId &&
            editsSameRack(current, action, context)
        ) {
            bypassed = action.payload.bypassed;
        }
    }
    return bypassed;
}

/** The flag the action replaces: as the batch leaves it, else live, else the one the action expects. */
function previousBypassedOf(action: BypassAction, context: HandlerValidationContext | undefined): boolean {
    const rack = resolveDescribedProcessorRack(action.payload, context);
    const processor = projectBatchYeastProcessor(rack, action.payload.processorId, context);
    if (!processor) {
        return action.payload.expectedBypassed;
    }
    return context ? plannedBypassed(processor.bypassed, context, action) : processor.bypassed;
}

export const handleSetYeastProcessorBypass = createHandler<'setYeastProcessorBypass'>({
    // Conflicts when the live bypass flag no longer matches `expectedBypassed`,
    // or the processor vanished. Per-key only: a peer edit anywhere else on the
    // rack never blocks the undo (#2111). Proven by the `canReportConflict`
    // registry honesty spec; undo step-over (#2881) relies on it.
    canReportConflict: true,
    validate: (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        const processor = projectBatchYeastProcessor(rack, action.payload.processorId, context);
        if (!processor) {
            return false;
        }
        return (
            admitsBatchYeastEdit(action, context) &&
            plannedBypassed(processor.bypassed, context, action) === action.payload.expectedBypassed
        );
    },
    execute: (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        if (!rack || !processor) {
            return { status: 'conflict' };
        }
        if (processor.bypassed !== action.payload.expectedBypassed) {
            return { status: 'conflict' };
        }
        let grooveChanged: boolean;
        if (context?.executionMode === 'isolated-preview') {
            grooveChanged = setYeastProcessorBypass(
                rack.deviceId,
                action.payload.processorId,
                action.payload.bypassed,
                { deferRuntime: true }
            );
        } else {
            grooveChanged = setYeastProcessorBypass(rack.deviceId, action.payload.processorId, action.payload.bypassed);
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
        return processor !== undefined && processor.bypassed === action.payload.bypassed;
    },
    canReapplyAfterDivergence: (action) => Object.hasOwn(action.payload, 'expectedBypassed'),
    describe: (action, context) => {
        const rack = resolveDescribedProcessorRack(action.payload, context);
        const previousBypassed = previousBypassedOf(action, context);
        return {
            label: 'Set Yeast bypass',
            inverseAction: {
                type: 'setYeastProcessorBypass',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        bypassed: previousBypassed,
                        expectedBypassed: action.payload.bypassed,
                    },
                    rack
                ),
            },
            // Redo runs against the post-undo state, whose bypass flag is
            // exactly the pre-execution flag read here.
            redoAction: {
                type: 'setYeastProcessorBypass',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        bypassed: action.payload.bypassed,
                        expectedBypassed: previousBypassed,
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
    validateSessionEntry: isSetYeastProcessorBypassSessionEntry,
    undoable: true,
});
