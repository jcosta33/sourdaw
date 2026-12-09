import { isRecord } from '#/utils/structuralEquality';

export { isRecord };

/** Reject prototype-polluting keys before indexing a clip or contour map. */
export function isSafeRecordKey(key: string): boolean {
    return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

export function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Validate an array of finite numbers and return a fresh cloned copy, or
 * `null` when the input is not an array or contains any non-finite element.
 */
export function sanitizeFiniteNumberArray(value: unknown): number[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    const numbers: number[] = [];
    for (const item of value) {
        if (!isFiniteNumber(item)) {
            return null;
        }
        numbers.push(item);
    }

    return numbers;
}
