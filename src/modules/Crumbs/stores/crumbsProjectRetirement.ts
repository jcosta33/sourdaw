const listeners = new Set<() => void>();
const pendingRetirementOwners = new Set<symbol>();
const changeWaiters = new Set<() => void>();
let retirementGeneration = 0;

function notifyChangeWaiters(): void {
    const waiters = [...changeWaiters];
    changeWaiters.clear();
    for (const waiter of waiters) {
        waiter();
    }
}

export function waitForCrumbsProjectRetirementChange(): Promise<void> {
    return new Promise((resolve) => {
        changeWaiters.add(resolve);
    });
}

export function readCrumbsProjectRetirementGeneration(): number {
    return retirementGeneration;
}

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
    retirementGeneration += 1;
    notifyChangeWaiters();
}

export function releaseCrumbsProjectRetirementPending(owner: symbol): void {
    pendingRetirementOwners.delete(owner);
    notifyChangeWaiters();
}

/**
 * Cancel a pending retirement whose owner will never project. Draining the set
 * cancels waiting loads; another pending owner still owes the projection.
 */
export function cancelCrumbsProjectRetirementPending(owner: symbol): void {
    if (!pendingRetirementOwners.delete(owner)) {
        return;
    }
    if (pendingRetirementOwners.size === 0) {
        retirementGeneration += 1;
    }
    notifyChangeWaiters();
}

export function notifyCrumbsProjectRetirement(): void {
    for (const listener of listeners) {
        listener();
    }
}
