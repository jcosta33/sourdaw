import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';
import { type YeastProcessorInfo } from '../stores/yeastStore';

import { type AddressedRack, findRackProcessor, resolveAddRack, resolveProcessorRack } from './rackState';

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
        if (action.type !== 'addYeastProcessor' && action.type !== 'removeYeastProcessor') {
            continue;
        }
        if (action.payload.processorId !== processorId) {
            continue;
        }
        const actionRack =
            action.type === 'addYeastProcessor'
                ? resolveAddRack(action.payload, context)
                : resolveProcessorRack(action.payload, context);
        if (actionRack?.deviceId !== rack.deviceId) {
            continue;
        }
        if (action.type === 'removeYeastProcessor') {
            processor = undefined;
        } else {
            processor = action.payload.restore?.processor ?? {
                id: processorId,
                type: action.payload.type,
                name: action.payload.name,
                bypassed: false,
                params: createInitialYeastProcessorParams(action.payload.type),
            };
        }
    }
    return processor;
}
