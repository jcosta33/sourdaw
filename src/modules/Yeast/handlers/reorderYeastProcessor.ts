import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { reorderYeastProcessor } from '../useCases/reorderYeastProcessor';

import { admitsBatchYeastEdit } from './admitsBatchYeastEdit';
import {
    bindFreshRackDevice,
    editsSameRack,
    moveProcessorId,
    processorOrder,
    resolveDescribedProcessorRack,
    resolveProcessorRack,
    resolveNoopProcessorRack,
    withRackDevice,
} from './rackState';
import { isReorderYeastProcessorSessionEntry } from './yeastSessionEntryValidators';

function isSameOrder(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((id, index) => id === right[index]);
}

type ReorderAction = Extract<AppAction, { type: 'reorderYeastProcessor' }>;

/** The rack's id sequence as the batch's preceding reorder actions on the same
 *  rack leave it. An undo batch replays inverses sequentially, so a guard must
 *  read the projected sequence, not the live pre-batch one. */
function plannedOrder(
    liveOrder: readonly string[],
    context: HandlerValidationContext,
    current: ReorderAction
): readonly string[] {
    let order = liveOrder;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (action.type === 'reorderYeastProcessor' && editsSameRack(current, action, context)) {
            order = moveProcessorId(order, action.payload.processorId, action.payload.toIndex);
        }
    }
    return order;
}

export const handleReorderYeastProcessor = createHandler<'reorderYeastProcessor'>({
    // Conflicts when the rack's processor-id SEQUENCE no longer matches
    // `expectedOrder`, or the processor vanished. Sequence-only: a peer editing
    // a parameter anywhere on the rack never blocks the undo (#2111). Proven by
    // the `canReportConflict` registry honesty spec; undo step-over (#2881)
    // relies on it.
    canReportConflict: true,
    validate: (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        if (!rack) {
            return false;
        }
        const planned = plannedOrder(processorOrder(rack.state), context, action);
        // The move runs against the rack the plan reads, so a processor it lacks or a slot past the end is refused unwritten.
        return (
            admitsBatchYeastEdit(action, context) &&
            isSameOrder(planned, action.payload.expectedOrder) &&
            planned.includes(action.payload.processorId) &&
            action.payload.toIndex >= 0 &&
            action.payload.toIndex < planned.length
        );
    },
    execute: (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        if (!rack) {
            return { status: 'conflict' };
        }
        const order = processorOrder(rack.state);
        if (!isSameOrder(order, action.payload.expectedOrder)) {
            return { status: 'conflict' };
        }
        const fromIndex = order.indexOf(action.payload.processorId);
        if (fromIndex < 0 || action.payload.toIndex < 0 || action.payload.toIndex >= order.length) {
            return { status: 'conflict' };
        }
        if (fromIndex === action.payload.toIndex) {
            return { status: 'no-write' };
        }
        let grooveChanged: boolean;
        if (context?.executionMode === 'isolated-preview') {
            grooveChanged = reorderYeastProcessor(rack.deviceId, fromIndex, action.payload.toIndex, {
                deferRuntime: true,
            });
        } else {
            grooveChanged = reorderYeastProcessor(rack.deviceId, fromIndex, action.payload.toIndex);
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
        if (!rack) {
            return false;
        }
        const index = rack.state.processors.findIndex((candidate) => candidate.id === action.payload.processorId);
        return index >= 0 && index === action.payload.toIndex;
    },
    canReapplyAfterDivergence: (action) => Object.hasOwn(action.payload, 'expectedOrder'),
    describe: (action, context) => {
        const rack = resolveDescribedProcessorRack(action.payload, context);
        const liveOrder = rack ? processorOrder(rack.state) : [];
        const currentOrder = context ? plannedOrder(liveOrder, context, action) : liveOrder;
        const fromIndex = currentOrder.indexOf(action.payload.processorId);
        const movedOrder = moveProcessorId(currentOrder, action.payload.processorId, action.payload.toIndex);
        let inverseAction: Extract<AppAction, { type: 'reorderYeastProcessor' }> | null = null;
        if (fromIndex >= 0 && fromIndex !== action.payload.toIndex) {
            inverseAction = {
                type: 'reorderYeastProcessor',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        toIndex: fromIndex,
                        expectedOrder: movedOrder,
                    },
                    rack
                ),
            };
        }
        return {
            label: 'Reorder Yeast processor',
            // Self-inverse: moving back is guarded on the post-move sequence,
            // which is exactly what this move produces.
            inverseAction,
            redoAction: {
                type: 'reorderYeastProcessor',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        toIndex: action.payload.toIndex,
                        expectedOrder: currentOrder,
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
    validateSessionEntry: isReorderYeastProcessorSessionEntry,
    undoable: true,
});
