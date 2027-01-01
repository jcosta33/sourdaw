import { readYeastRack } from '../stores/yeastStore';

import { YEAST_TEMPLATE_SCHEMA_VERSION } from './yeastTemplateSchemaVersion';

export function captureYeastTemplateState(deviceId: string) {
    const processors = readYeastRack(deviceId).processors.map((processor) => ({
        id: processor.id,
        type: processor.type,
        name: processor.name,
        bypassed: processor.bypassed,
        params: structuredClone(processor.params ?? {}),
    }));

    if (processors.length === 0) {
        return null;
    }

    return { version: YEAST_TEMPLATE_SCHEMA_VERSION, data: { processors } };
}
