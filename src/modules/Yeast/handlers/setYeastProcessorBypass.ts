import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { setYeastProcessorBypass } from '../useCases/setYeastProcessorBypass';

import { admitsBatchYeastEdit } from './admitsBatchYeastEdit';
import { findRackProcessor, resolveProcessorRack, withRackDevice } from './rackState';

type BypassPayload = { processorId: string; expectedBypassed: boolean; deviceId?: string };

/** The bypass state as the batch's preceding same-processor actions leave it. */
function plannedBypassed(liveBypassed: boolean, context: HandlerValidationContext, processorId: string): boolean {
    let bypassed = liveBypassed;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (action.type === 'setYeastProcessorBypass' && action.payload.processorId === processorId) {
            bypassed = action.payload.bypassed;
        }
    }
    return bypassed;
}

/** The flag the action replaces: as the batch leaves it, else live, else the one the action expects. */
function previousBypassedOf(payload: BypassPayload, context: HandlerValidationContext | undefined): boolean {
    const processor = findRackProcessor(resolveProcessorRack(payload), payload.processorId);
    if (!processor) {
        return payload.expectedBypassed;
    }
    return context ? plannedBypassed(processor.bypassed, context, payload.processorId) : processor.bypassed;
}

export const handleSetYeastProcessorBypass = createHandler<'setYeastProcessorBypass'>({
    // Conflicts when the live bypass flag no longer matches `expectedBypassed`,
    // or the processor vanished. Per-key only: a peer edit anywhere else on the
    // rack never blocks the undo (#2111). Proven by the `canReportConflict`
    // registry honesty spec; undo step-over (#2881) relies on it.
    canReportConflict: true,
    validate: (action, context) => {
        const processor = findRackProcessor(resolveProcessorRack(action.payload), action.payload.processorId);
        if (!processor) {
            return false;
        }
        return (
            admitsBatchYeastEdit(action, context) &&
            plannedBypassed(processor.bypassed, context, action.payload.processorId) === action.payload.expectedBypassed
        );
    },
    execute: (action) => {
        const rack = resolveProcessorRack(action.payload);
        const processor = findRackProcessor(rack, action.payload.processorId);
        if (!rack || !processor) {
            return { status: 'conflict' };
        }
        if (processor.bypassed !== action.payload.expectedBypassed) {
            return { status: 'conflict' };
        }
        const grooveChanged = setYeastProcessorBypass(
            rack.deviceId,
            action.payload.processorId,
            action.payload.bypassed
        );
        if (!grooveChanged) {
            return { status: 'written' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    isNoop: (action) => {
        const processor = findRackProcessor(resolveProcessorRack(action.payload), action.payload.processorId);
        return processor !== undefined && processor.bypassed === action.payload.bypassed;
    },
    canReapplyAfterDivergence: (action) => Object.hasOwn(action.payload, 'expectedBypassed'),
    describe: (action, context) => {
        const rack = resolveProcessorRack(action.payload);
        const previousBypassed = previousBypassedOf(action.payload, context);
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
    undoable: true,
});
