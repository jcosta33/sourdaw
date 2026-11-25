import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { setYeastProcessorBypass } from '../useCases/setYeastProcessorBypass';

import { findLiveProcessor, hasUnprojectedRackWrite } from './rackState';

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
function previousBypassedOf(
    payload: { processorId: string; expectedBypassed: boolean },
    context: HandlerValidationContext | undefined
): boolean {
    const processor = findLiveProcessor(payload.processorId);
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
        const processor = findLiveProcessor(action.payload.processorId);
        if (!processor) {
            return false;
        }
        return (
            plannedBypassed(processor.bypassed, context, action.payload.processorId) === action.payload.expectedBypassed
        );
    },
    execute: (action) => {
        const processor = findLiveProcessor(action.payload.processorId);
        if (!processor) {
            return { status: 'conflict' };
        }
        if (processor.bypassed !== action.payload.expectedBypassed) {
            return { status: 'conflict' };
        }
        const grooveChanged = setYeastProcessorBypass(action.payload.processorId, action.payload.bypassed);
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
        const processor = findLiveProcessor(action.payload.processorId);
        return processor !== undefined && processor.bypassed === action.payload.bypassed;
    },
    canReapplyAfterDivergence: (action) => Object.hasOwn(action.payload, 'expectedBypassed'),
    describe: (action, context) => {
        if (hasUnprojectedRackWrite(context, action.payload.processorId, 'none')) {
            return { label: 'Set Yeast bypass', inverseAction: null };
        }
        const previousBypassed = previousBypassedOf(action.payload, context);
        return {
            label: 'Set Yeast bypass',
            inverseAction: {
                type: 'setYeastProcessorBypass',
                payload: {
                    processorId: action.payload.processorId,
                    bypassed: previousBypassed,
                    expectedBypassed: action.payload.bypassed,
                },
            },
            // Redo runs against the post-undo state, whose bypass flag is
            // exactly the pre-execution flag read here.
            redoAction: {
                type: 'setYeastProcessorBypass',
                payload: {
                    processorId: action.payload.processorId,
                    bypassed: action.payload.bypassed,
                    expectedBypassed: previousBypassed,
                },
            },
        };
    },
    undoable: true,
});
