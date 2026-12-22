import { inFlightProjectLoads } from './inFlightProjectLoads';

/** Resolves once no tracked load is in flight, including one that starts meanwhile. */
export async function whenProjectLoadsSettled(): Promise<void> {
    while (inFlightProjectLoads.size > 0) {
        await Promise.all(inFlightProjectLoads);
    }
}
