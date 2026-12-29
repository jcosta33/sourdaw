// Shared predicates for runtime action payload validation. Domain-free: both the
// owners that publish validators and the AI action boundary read this one copy.

export function isObj(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

export function isInRange(value: unknown, min: number, max: number): value is number {
    return isNumber(value) && value >= min && value <= max;
}

export function isPositiveNumber(value: unknown): value is number {
    return isNumber(value) && value > 0;
}

export function isNonNegativeNumber(value: unknown): value is number {
    return isNumber(value) && value >= 0;
}

export function isOptionalOwn(
    object: Record<string, unknown>,
    key: string,
    check: (value: unknown) => boolean
): boolean {
    if (!Object.hasOwn(object, key)) {
        return !(key in object);
    }

    const value = object[key];
    return value === undefined || check(value);
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Reflect.ownKeys(value).every((key) => typeof key === 'string' && keys.includes(key));
}

export function hasNoPayload(value: unknown): value is undefined {
    return value === undefined;
}
