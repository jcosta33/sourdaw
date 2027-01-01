import { readTimeOperationPlanObject } from './readTimeOperationPlanObject';
import { timeOperationStateCodec } from './timeOperationStateCodec';

const OWNER_PLAN_KEYS = ['version', 'expected', 'replacement'] as const;

export function readTimeOperationOwnerPlan(value: unknown): Record<string, unknown> | null {
    if (value === null) {
        return null;
    }

    let properties = readTimeOperationPlanObject(value, OWNER_PLAN_KEYS);
    if (!properties) {
        const decoded = timeOperationStateCodec.decodeOpaqueJsonPlan(value);
        properties = readTimeOperationPlanObject(decoded, OWNER_PLAN_KEYS);
    }
    if (!properties || properties.version !== 1) {
        return null;
    }
    return properties;
}
