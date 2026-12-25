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

function hasSameOwnKeyCount(record: object, expectedCount: number): boolean {
    let count = 0;
    for (const key in record) {
        if (Object.hasOwn(record, key)) {
            count += 1;
            if (count > expectedCount) {
                return false;
            }
        }
    }
    return count === expectedCount;
}

function matchingCapturedField(
    base: object,
    desired: object,
    presence: object,
    key: string,
    trustedJsonDesiredAndPresence: boolean
): boolean {
    const left = Object.getOwnPropertyDescriptor(base, key);
    if (!left || !left.enumerable || !('value' in left)) {
        return false;
    }
    if (trustedJsonDesiredAndPresence) {
        if (!Object.hasOwn(desired, key) || !Object.hasOwn(presence, key)) {
            return false;
        }
        return isCompleteCapturedSubtree(
            left.value,
            (desired as Record<string, unknown>)[key],
            (presence as Record<string, unknown>)[key],
            true
        );
    }
    const middle = Object.getOwnPropertyDescriptor(desired, key);
    const right = Object.getOwnPropertyDescriptor(presence, key);
    if (!middle || !right || !middle.enumerable || !right.enumerable) {
        return false;
    }
    if (!('value' in middle) || !('value' in right)) {
        return false;
    }
    return isCompleteCapturedSubtree(left.value, middle.value, right.value, false);
}

function matchingCapturedArrayElement(
    base: unknown[],
    desired: unknown[],
    presence: unknown[],
    index: number,
    trustedJsonDesiredAndPresence: boolean
): boolean {
    const left = Object.getOwnPropertyDescriptor(base, index);
    if (!left || !left.enumerable || !('value' in left)) {
        return false;
    }
    if (trustedJsonDesiredAndPresence) {
        return isCompleteCapturedSubtree(left.value, desired[index], presence[index], true);
    }
    const key = String(index);
    const middle = Object.getOwnPropertyDescriptor(desired, key);
    const right = Object.getOwnPropertyDescriptor(presence, key);
    if (!middle || !right || !middle.enumerable || !right.enumerable || !('value' in middle) || !('value' in right)) {
        return false;
    }
    return isCompleteCapturedSubtree(left.value, middle.value, right.value, false);
}

function matchingCapturedArray(
    base: unknown[],
    desired: object,
    presence: object,
    baseKeyCount: number,
    trustedJsonDesiredAndPresence: boolean
): boolean {
    if (!Array.isArray(desired) || !Array.isArray(presence)) {
        return false;
    }
    if (baseKeyCount !== base.length + 1 || base.length !== desired.length || base.length !== presence.length) {
        return false;
    }
    if (
        !trustedJsonDesiredAndPresence &&
        (Reflect.ownKeys(desired).length !== baseKeyCount || Reflect.ownKeys(presence).length !== baseKeyCount)
    ) {
        return false;
    }
    for (let index = 0; index < base.length; index += 1) {
        if (!matchingCapturedArrayElement(base, desired, presence, index, trustedJsonDesiredAndPresence)) {
            return false;
        }
    }
    return true;
}

function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null;
}

function matchingCapturedKeys(
    base: object,
    desired: object,
    presence: object,
    keys: PropertyKey[],
    trustedJsonDesiredAndPresence: boolean
): boolean {
    for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        if (typeof key !== 'string') {
            return false;
        }
        if (!matchingCapturedField(base, desired, presence, key, trustedJsonDesiredAndPresence)) {
            return false;
        }
    }
    return true;
}

/**
 * Prove the detached capture contains exactly the writer's plain JSON subtree.
 * When `trustedJsonDesiredAndPresence` is true, the caller guarantees `desired`
 * and `presence` are fresh `JSON.parse(JSON.stringify(...))` outputs, so their
 * shapes need no descriptor or `Reflect.ownKeys` inspection while `base` keeps
 * every check.
 */
export function isCompleteCapturedSubtree(
    base: unknown,
    desired: unknown,
    presence: unknown,
    trustedJsonDesiredAndPresence = false
): boolean {
    if (!isObject(base)) {
        return isSameJsonScalar(base, desired, presence);
    }
    if (!isObject(desired) || !isObject(presence)) {
        return false;
    }
    if (!trustedJsonDesiredAndPresence && !hasMatchingPlainShape(base, desired, presence)) {
        return false;
    }
    if (trustedJsonDesiredAndPresence) {
        const prototype = Array.isArray(base) ? Array.prototype : Object.prototype;
        if (Object.getPrototypeOf(base) !== prototype) {
            return false;
        }
    }
    const keys = Reflect.ownKeys(base);
    if (Array.isArray(base)) {
        return matchingCapturedArray(base, desired, presence, keys.length, trustedJsonDesiredAndPresence);
    }
    if (trustedJsonDesiredAndPresence) {
        if (Array.isArray(desired) || Array.isArray(presence)) {
            return false;
        }
        if (!hasSameOwnKeyCount(desired, keys.length) || !hasSameOwnKeyCount(presence, keys.length)) {
            return false;
        }
    } else if (Reflect.ownKeys(desired).length !== keys.length || Reflect.ownKeys(presence).length !== keys.length) {
        return false;
    }
    return matchingCapturedKeys(base, desired, presence, keys, trustedJsonDesiredAndPresence);
}
