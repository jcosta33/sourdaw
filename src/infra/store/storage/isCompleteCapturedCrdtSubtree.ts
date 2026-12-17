function isSameJsonScalar(base: unknown, desired: unknown, presence: unknown): boolean {
    const isJsonScalar =
        base === null ||
        typeof base === 'string' ||
        typeof base === 'boolean' ||
        (typeof base === 'number' && Number.isFinite(base));
    return isJsonScalar && Object.is(base, desired) && Object.is(base, presence);
}

function hasMatchingPlainShape(base: object, desired: object, presence: object): boolean {
    const prototype = Array.isArray(base) ? Array.prototype : Object.prototype;
    return (
        Object.getPrototypeOf(base) === prototype &&
        Object.getPrototypeOf(desired) === prototype &&
        Object.getPrototypeOf(presence) === prototype
    );
}

function matchingCapturedField(base: object, desired: object, presence: object, key: string): boolean {
    const left = Object.getOwnPropertyDescriptor(base, key);
    const middle = Object.getOwnPropertyDescriptor(desired, key);
    const right = Object.getOwnPropertyDescriptor(presence, key);
    if (!left || !middle || !right || !left.enumerable || !middle.enumerable || !right.enumerable) {
        return false;
    }
    if (!('value' in left) || !('value' in middle) || !('value' in right)) {
        return false;
    }
    return isCompleteCapturedSubtree(left.value, middle.value, right.value);
}

function matchingCapturedArray(base: unknown[], desired: object, presence: object, keyCount: number): boolean {
    if (!Array.isArray(desired) || !Array.isArray(presence)) {
        return false;
    }
    if (keyCount !== base.length + 1 || base.length !== desired.length || base.length !== presence.length) {
        return false;
    }
    for (let index = 0; index < base.length; index += 1) {
        if (!matchingCapturedField(base, desired, presence, String(index))) {
            return false;
        }
    }
    return true;
}

function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null;
}

function matchingCapturedKeys(base: object, desired: object, presence: object, keys: PropertyKey[]): boolean {
    for (const key of keys) {
        if (typeof key !== 'string') {
            return false;
        }
        if (!matchingCapturedField(base, desired, presence, key)) {
            return false;
        }
    }
    return true;
}

/** Prove the detached capture contains exactly the writer's plain JSON subtree. */
export function isCompleteCapturedSubtree(base: unknown, desired: unknown, presence: unknown): boolean {
    if (!isObject(base)) {
        return isSameJsonScalar(base, desired, presence);
    }
    if (!isObject(desired) || !isObject(presence) || !hasMatchingPlainShape(base, desired, presence)) {
        return false;
    }
    const keys = Reflect.ownKeys(base);
    if (Reflect.ownKeys(desired).length !== keys.length || Reflect.ownKeys(presence).length !== keys.length) {
        return false;
    }
    if (Array.isArray(base)) {
        return matchingCapturedArray(base, desired, presence, keys.length);
    }
    return matchingCapturedKeys(base, desired, presence, keys);
}

