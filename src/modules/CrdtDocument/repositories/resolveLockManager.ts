/** Resolve the platform Web Locks manager, if present. */
export function resolveLockManager(): LockManager | undefined {
    if (typeof navigator === 'undefined') {
        return undefined;
    }
    return navigator.locks;
}
