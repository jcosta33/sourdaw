import { type HandlerValidationContext } from '#/utils/handlerContract';

import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';
import { type YeastProcessorInfo } from '../stores/yeastStore';

import { type AddressedRack, findRackProcessor, resolveAddRack } from './rackState';

/** The processor after the structural steps preceding this edit on its resolved rack. */
export function projectBatchYeastProcessor(
    rack: AddressedRack | null,
    processorId: string,
    context: HandlerValidationContext | undefined
): YeastProcessorInfo | undefined {
    if (!rack) {
        return undefined;
    }
    let processor = findRackProcessor(rack, processorId);
    if (!context) {
        return processor;
    }
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (action.type !== 'addYeastProcessor') {
            continue;
        }
        if (action.payload.processorId !== processorId) {
            continue;
        }
        const actionRack = resolveAddRack(action.payload, context);
        if (actionRack?.deviceId !== rack.deviceId) {
            continue;
        }
        processor = action.payload.restore?.processor ?? {
            id: processorId,
            type: action.payload.type,
            name: action.payload.name,
            bypassed: false,
            params: createInitialYeastProcessorParams(action.payload.type),
        };
    }
    return processor;
}
