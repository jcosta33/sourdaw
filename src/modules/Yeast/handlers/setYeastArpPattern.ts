import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type ArpStep, decodeArpPatternParams } from '../models/ArpPattern';
import { setYeastArpPattern } from '../useCases/setYeastArpPattern';

import { admitsBatchYeastEdit } from './admitsBatchYeastEdit';
import { projectBatchYeastProcessor } from './projectBatchYeastProcessor';
import {
    bindFreshRackDevice,
    editsSameRack,
    findRackProcessor,
    isSameSnapshot,
    resolveDescribedProcessorRack,
    resolveProcessorRack,
    resolveNoopProcessorRack,
    withRackDevice,
} from './rackState';
import { isSetYeastArpPatternSessionEntry } from './yeastSessionEntryValidators';

type ArpPatternAction = Extract<AppAction, { type: 'setYeastArpPattern' }>;

/** The pattern as the batch's preceding actions on the same processor of the
 *  same rack leave it. A paint stroke replays its inverses as one batch, so a
 *  guard must read the sequentially projected pattern, not the live pre-batch one. */
function plannedSteps(
    liveSteps: readonly ArpStep[],
    context: HandlerValidationContext,
    current: ArpPatternAction
): readonly ArpStep[] {
    let steps: readonly ArpStep[] = liveSteps;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (
            action.type === 'setYeastArpPattern' &&
            action.payload.processorId === current.payload.processorId &&
            editsSameRack(current, action, context)
        ) {
            steps = action.payload.steps;
        }
    }
    return steps;
}

export const handleSetYeastArpPattern = createHandler<'setYeastArpPattern'>({
    // Conflicts when the live DECODED pattern no longer matches `expectedSteps`,
    // or the processor vanished or is not an arpeggiator. The guard compares
    // only the `pattern_*` subset, so a peer editing another parameter of the
    // same processor never blocks the undo (#2111). Proven by the
    // `canReportConflict` registry honesty spec; undo step-over (#2881) relies
    // on it.
    canReportConflict: true,
    validate: (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        const processor = projectBatchYeastProcessor(rack, action.payload.processorId, context);
        if (processor?.type !== 'arpeggiator') {
            return false;
        }
        if (!admitsBatchYeastEdit(action, context)) {
            return false;
        }
        const { expectedSteps } = action.payload;
        if (expectedSteps === undefined) {
            return true;
        }
        return isSameSnapshot(plannedSteps(decodeArpPatternParams(processor.params), context, action), expectedSteps);
    },
    execute: async (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        if (!rack || processor?.type !== 'arpeggiator') {
            return { status: 'conflict' };
        }
        const { expectedSteps } = action.payload;
        if (expectedSteps !== undefined && !isSameSnapshot(decodeArpPatternParams(processor.params), expectedSteps)) {
            return { status: 'conflict' };
        }
        // The use case writes the store before its first await, so the write
        // lands inside the dispatch's storage transaction; the awaited tail
        // only pushes the runtime projection to the worker.
        let grooveChanged: boolean;
        if (context?.executionMode === 'isolated-preview') {
            grooveChanged = await setYeastArpPattern(rack.deviceId, action.payload.processorId, action.payload.steps, {
                deferRuntime: true,
            });
        } else {
            grooveChanged = await setYeastArpPattern(rack.deviceId, action.payload.processorId, action.payload.steps);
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
        if (processor?.type !== 'arpeggiator') {
            return false;
        }
        return isSameSnapshot(decodeArpPatternParams(processor.params), action.payload.steps);
    },
    canReapplyAfterDivergence: (action) => action.payload.expectedSteps !== undefined,
    describe: (action, context) => {
        const rack = resolveDescribedProcessorRack(action.payload, context);
        const processor = projectBatchYeastProcessor(rack, action.payload.processorId, context);
        const liveSteps = processor ? decodeArpPatternParams(processor.params) : [];
        const previousSteps = context ? plannedSteps(liveSteps, context, action) : liveSteps;
        let inverseAction: Extract<AppAction, { type: 'setYeastArpPattern' }> | null = null;
        if (!isSameSnapshot(previousSteps, action.payload.steps)) {
            inverseAction = {
                type: 'setYeastArpPattern',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        steps: previousSteps,
                        expectedSteps: action.payload.steps,
                    },
                    rack
                ),
            };
        }
        return {
            label: 'Set arp pattern',
            inverseAction,
            // Redo runs against the post-undo state, whose pattern is exactly
            // the pre-execution pattern read here.
            redoAction: {
                type: 'setYeastArpPattern',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        steps: action.payload.steps,
                        expectedSteps: previousSteps,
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
    validateSessionEntry: isSetYeastArpPatternSessionEntry,
    undoable: true,
});
