const inFlight = new Set<Promise<void>>();

/** Make `load` visible to a branch transition of this tab until it settles. */
export function trackProjectLoad<TResult>(load: Promise<TResult>): Promise<TResult> {
    // The load's own caller reports a failure; here it only ends the wait.
    function forget(): void {
        inFlight.delete(settled);
    }
    const settled: Promise<void> = load.then(forget, forget);
    inFlight.add(settled);
    return load;
}

/** Resolves once no tracked load is in flight, including one that starts meanwhile. */
export async function whenProjectLoadsSettled(): Promise<void> {
    while (inFlight.size > 0) {
        await Promise.all(inFlight);
    }
}
