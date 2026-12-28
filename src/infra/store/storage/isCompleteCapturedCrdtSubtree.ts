type CapturedSubtreeArgs = {
    readonly base: object;
    readonly desired: object;
    readonly presence: object;
    readonly trustedJsonDesiredAndPresence: boolean;
};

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

function isEnumerableDataDescriptor(descriptor: PropertyDescriptor | undefined): descriptor is PropertyDescriptor {
    return Boolean(descriptor && descriptor.enumerable && 'value' in descriptor);
}

function matchingCapturedField(args: CapturedSubtreeArgs, key: string): boolean {
    const left = Object.getOwnPropertyDescriptor(args.base, key);
    if (!isEnumerableDataDescriptor(left)) {
        return false;
    }
    if (args.trustedJsonDesiredAndPresence) {
        if (!Object.hasOwn(args.desired, key) || !Object.hasOwn(args.presence, key)) {
            return false;
        }
        return isCompleteCapturedSubtree(
            left.value,
            (args.desired as Record<string, unknown>)[key],
            (args.presence as Record<string, unknown>)[key],
            true
        );
    }
    const middle = Object.getOwnPropertyDescriptor(args.desired, key);
    const right = Object.getOwnPropertyDescriptor(args.presence, key);
    if (!isEnumerableDataDescriptor(middle) || !isEnumerableDataDescriptor(right)) {
        return false;
    }
    return isCompleteCapturedSubtree(left.value, middle.value, right.value, false);
}

function matchingCapturedArrayElement(
    args: CapturedSubtreeArgs & { readonly base: unknown[] },
    index: number
): boolean {
    const left = Object.getOwnPropertyDescriptor(args.base, index);
    if (!isEnumerableDataDescriptor(left)) {
        return false;
    }
    const desiredList = args.desired as unknown[];
    const presenceList = args.presence as unknown[];
    if (args.trustedJsonDesiredAndPresence) {
        return isCompleteCapturedSubtree(left.value, desiredList[index], presenceList[index], true);
    }
    const key = String(index);
    const middle = Object.getOwnPropertyDescriptor(desiredList, key);
    const right = Object.getOwnPropertyDescriptor(presenceList, key);
    if (!isEnumerableDataDescriptor(middle) || !isEnumerableDataDescriptor(right)) {
        return false;
    }
    return isCompleteCapturedSubtree(left.value, middle.value, right.value, false);
}

function matchingCapturedArray(
    args: CapturedSubtreeArgs & { readonly base: unknown[] },
    baseKeyCount: number
): boolean {
    if (!Array.isArray(args.desired) || !Array.isArray(args.presence)) {
        return false;
    }
    if (
        baseKeyCount !== args.base.length + 1 ||
        args.base.length !== args.desired.length ||
        args.base.length !== args.presence.length
    ) {
        return false;
    }
    if (
        !args.trustedJsonDesiredAndPresence &&
        (Reflect.ownKeys(args.desired).length !== baseKeyCount ||
            Reflect.ownKeys(args.presence).length !== baseKeyCount)
    ) {
        return false;
    }
    for (let index = 0; index < args.base.length; index += 1) {
        if (!matchingCapturedArrayElement(args, index)) {
            return false;
        }
    }
    return true;
}

function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null;
}

function matchingCapturedKeys(args: CapturedSubtreeArgs, keys: PropertyKey[]): boolean {
    for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        if (typeof key !== 'string' || !matchingCapturedField(args, key)) {
            return false;
        }
    }
    return true;
}

function hasValidContainerShapes(args: CapturedSubtreeArgs): boolean {
    if (!args.trustedJsonDesiredAndPresence) {
        return hasMatchingPlainShape(args.base, args.desired, args.presence);
    }
    const prototype = Array.isArray(args.base) ? Array.prototype : Object.prototype;
    return Object.getPrototypeOf(args.base) === prototype;
}

function hasMatchingRecordKeyCounts(args: CapturedSubtreeArgs, baseKeyCount: number): boolean {
    if (args.trustedJsonDesiredAndPresence) {
        if (Array.isArray(args.desired) || Array.isArray(args.presence)) {
            return false;
        }
        return hasSameOwnKeyCount(args.desired, baseKeyCount) && hasSameOwnKeyCount(args.presence, baseKeyCount);
    }
    return (
        Reflect.ownKeys(args.desired).length === baseKeyCount && Reflect.ownKeys(args.presence).length === baseKeyCount
    );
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
    const args: CapturedSubtreeArgs = { base, desired, presence, trustedJsonDesiredAndPresence };
    if (!hasValidContainerShapes(args)) {
        return false;
    }
    const keys = Reflect.ownKeys(base);
    if (Array.isArray(base)) {
        return matchingCapturedArray({ ...args, base }, keys.length);
    }
    if (!hasMatchingRecordKeyCounts(args, keys.length)) {
        return false;
    }
    return matchingCapturedKeys(args, keys);
}
