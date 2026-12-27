import { inFlightProjectLoads } from './inFlightProjectLoads';

/** Make `load` visible to a branch transition of this tab until it settles. */
export function trackProjectLoad<TResult>(load: Promise<TResult>): Promise<TResult> {
    // The load's own caller reports a failure; here it only ends the wait.
    function forget(): void {
        inFlightProjectLoads.delete(settled);
    }
    const settled: Promise<void> = load.then(forget, forget);
    inFlightProjectLoads.add(settled);
    return load;
}
