import { isRecord, normalizeProcessors } from '../stores/yeastRackCodec';
import { writeYeastRackForDevice } from '../stores/yeastStore';

import { cloneYeastProcessors } from './cloneYeastProcessors';
import { YEAST_TEMPLATE_SCHEMA_VERSION } from './yeastTemplateSchemaVersion';

function isDictionary(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

export function prepareYeastTemplateRestore(deviceId: string, state: unknown): () => void {
    if (
        !isDictionary(state) ||
        state.version !== YEAST_TEMPLATE_SCHEMA_VERSION ||
        !isDictionary(state.data) ||
        !Array.isArray(state.data.processors)
    ) {
        throw new Error('Invalid Yeast template state');
    }

    const values: unknown[] = state.data.processors;
    for (const value of values) {
        if (!isDictionary(value) || !isDictionary(value.params)) {
            throw new Error('Invalid Yeast template processor');
        }
        if (
            Object.values(value.params).some(
                (parameter) => typeof parameter !== 'number' || !Number.isFinite(parameter)
            )
        ) {
            throw new Error('Invalid Yeast template parameter');
        }
    }

    const normalized = normalizeProcessors(values);
    if (normalized.length !== values.length) {
        throw new Error('Invalid or duplicate Yeast template processors');
    }
    const processors = cloneYeastProcessors(normalized);

    return () => writeYeastRackForDevice(deviceId, processors);
}
