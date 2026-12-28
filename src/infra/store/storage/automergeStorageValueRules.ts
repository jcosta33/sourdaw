import { canonicalProjectionKey } from './projectionPreservesRawValue';

function isScalar(value: unknown): boolean {
    return typeof value !== 'object' || value === null;
}

function sameDurableValue(left: unknown, right: unknown): boolean {
    if (isScalar(left) || isScalar(right)) {
        return Object.is(left, right);
    }
    return canonicalProjectionKey(left) === canonicalProjectionKey(right);
}

function isCanonicalJsonValue(value: unknown): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return true;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value);
    }
    if (Array.isArray(value)) {
        return Array.from(value).every(isCanonicalJsonValue);
    }
    if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) {
        return false;
    }
    return Reflect.ownKeys(value).every((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return (
            typeof key === 'string' &&
            descriptor?.enumerable === true &&
            Object.hasOwn(descriptor, 'value') &&
            isCanonicalJsonValue(descriptor.value)
        );
    });
}

/** Value comparisons shared by durable-write replay and canonical slot mutations. */
export const automergeStorageValueRules = { sameDurableValue, isCanonicalJsonValue };
