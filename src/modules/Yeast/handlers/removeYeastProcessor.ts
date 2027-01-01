import { markGrooveTemplateProjectWrite } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { readYeastGrooveAssignments } from '../useCases/readYeastGrooveAssignments';
import { removeYeastProcessor } from '../useCases/removeYeastProcessor';

import {
    bindFreshRackDevice,
    findRackProcessor,
    isSameProcessorSnapshot,
    resolveDescribedProcessorRack,
    resolveProcessorRack,
    resolveNoopProcessorRack,
    withRackDevice,
} from './rackState';
import { hasStructuralCompensationProof, rememberStructuralInverse } from './structuralCompensation';
import { isRemoveYeastProcessorSessionEntry } from './yeastSessionEntryValidators';

export const handleRemoveYeastProcessor = createHandler<'removeYeastProcessor'>({
    // Conflicts when the live processor no longer matches `expectedProcessor`
    // — a peer edit inside that processor between snapshot and undo refuses
    // rather than silently dropping the edit. Per-key only: a peer edit to any
    // OTHER processor never blocks the undo (#2111). Proven by the
    // `canReportConflict` registry honesty spec; undo step-over (#2881) relies
    // on it.
    canReportConflict: true,
    validate: (action, context) => {
        const processor = findRackProcessor(resolveProcessorRack(action.payload, context), action.payload.processorId);
        return processor !== undefined && isSameProcessorSnapshot(processor, action.payload.expectedProcessor);
    },
    execute: (action, context) => {
        const rack = resolveProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        if (!rack || !processor) {
            return { status: 'conflict' };
        }
        if (!isSameProcessorSnapshot(processor, action.payload.expectedProcessor)) {
            return { status: 'conflict' };
        }
        // Also deletes the processor's groove assignments in the MIDI store;
        // the addYeastProcessor restore leg re-binds the ones captured below.
        let grooveChanged: boolean;
        if (context?.executionMode === 'isolated-preview') {
            grooveChanged = removeYeastProcessor(rack.deviceId, action.payload.processorId, { deferRuntime: true });
        } else {
            grooveChanged = removeYeastProcessor(rack.deviceId, action.payload.processorId);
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
        return rack ? findRackProcessor(rack, action.payload.processorId) === undefined : false;
    },
    canReapplyAfterDivergence: hasStructuralCompensationProof,
    describe: (action, context) => {
        const rack = resolveDescribedProcessorRack(action.payload, context);
        const processor = findRackProcessor(rack, action.payload.processorId);
        // describe() runs before the write, so these snapshots are the
        // processor and its groove assignments exactly as the restore leg
        // will re-insert / re-bind them.
        const grooveAssignments = processor ? readYeastGrooveAssignments(action.payload.processorId) : [];
        let inverseAction: Extract<AppAction, { type: 'addYeastProcessor' }> | null = null;
        if (processor !== undefined) {
            inverseAction = {
                type: 'addYeastProcessor',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        type: processor.type,
                        name: processor.name,
                        restore: {
                            processor,
                            atIndex: action.payload.expectedIndex,
                            grooveAssignments,
                        },
                    },
                    rack
                ),
            };
        }
        if (inverseAction) {
            rememberStructuralInverse(action, inverseAction, context);
        }
        return {
            label: 'Remove Yeast processor',
            inverseAction,
            redoAction: {
                type: 'removeYeastProcessor',
                payload: withRackDevice(
                    {
                        processorId: action.payload.processorId,
                        expectedProcessor: action.payload.expectedProcessor,
                        expectedIndex: action.payload.expectedIndex,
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
    validateSessionEntry: isRemoveYeastProcessorSessionEntry,
    undoable: true,
});
