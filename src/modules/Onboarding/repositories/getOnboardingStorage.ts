function isStorage(value: unknown): value is Storage {
    return (
        typeof value === 'object' &&
        value !== null &&
        'getItem' in value &&
        typeof value.getItem === 'function' &&
        'setItem' in value &&
        typeof value.setItem === 'function' &&
        'removeItem' in value &&
        typeof value.removeItem === 'function'
    );
}

export function getOnboardingStorage(): Storage | null {
    if (typeof window === 'undefined') {
        return null;
    }
    try {
        const storage: unknown = Reflect.get(window, 'localStorage');
        return isStorage(storage) ? storage : null;
    } catch {
        return null;
    }
}
