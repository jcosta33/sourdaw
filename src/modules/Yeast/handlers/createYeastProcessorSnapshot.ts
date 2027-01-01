import { type AppAction } from '#/utils/handlerContract';

import { createInitialYeastProcessorParams } from '../models/YeastProcessorInitialParams';

export function createYeastProcessorSnapshot(payload: Extract<AppAction, { type: 'addYeastProcessor' }>['payload']) {
    return {
        id: payload.processorId,
        type: payload.type,
        name: payload.name,
        bypassed: false,
        params: createInitialYeastProcessorParams(payload.type),
    };
}
