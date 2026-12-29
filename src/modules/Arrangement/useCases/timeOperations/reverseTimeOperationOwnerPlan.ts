import { readTimeOperationOwnerPlan } from './readTimeOperationOwnerPlan';
import { timeOperationStateCodec } from './timeOperationStateCodec';

export function reverseTimeOperationOwnerPlan(
    value: Record<string, unknown> | null
): Record<string, unknown> | null | false {
    if (value === null) {
        return null;
    }
    const properties = readTimeOperationOwnerPlan(value);
    if (!properties || properties.version !== 1) {
        return false;
    }

    const reversed = {
        version: 1,
        expected: properties.replacement,
        replacement: properties.expected,
    };
    const encoded = timeOperationStateCodec.encodeOpaqueJsonPlan(reversed);
    if (!encoded) {
        return false;
    }
    const cloned = timeOperationStateCodec.decodeOpaqueJsonPlan(encoded);
    if (!cloned) {
        return false;
    }
    return cloned;
}
