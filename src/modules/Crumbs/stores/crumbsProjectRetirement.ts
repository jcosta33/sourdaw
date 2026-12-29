const listeners = new Set<() => void>();

export function subscribeCrumbsProjectRetirement(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function notifyCrumbsProjectRetirement(): void {
    for (const listener of listeners) {
        listener();
    }
}
