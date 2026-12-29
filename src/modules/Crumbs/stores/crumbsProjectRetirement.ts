const listeners = new Set<() => void>();
const pendingRetirementOwners = new Set<symbol>();

export function subscribeCrumbsProjectRetirement(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** True while a destructive root replacement waits for its incoming projection. */
export function isCrumbsProjectRetirementPending(): boolean {
    return pendingRetirementOwners.size > 0;
}

export function markCrumbsProjectRetirementPending(owner: symbol): void {
    pendingRetirementOwners.add(owner);
}

export function releaseCrumbsProjectRetirementPending(owner: symbol): void {
    pendingRetirementOwners.delete(owner);
}

export function notifyCrumbsProjectRetirement(): void {
    for (const listener of listeners) {
        listener();
    }
}
