/** Resolve the platform Web Locks manager, if present. */
export function resolveLockManager(): LockManager | undefined {
    return globalThis.navigator?.locks;
}
