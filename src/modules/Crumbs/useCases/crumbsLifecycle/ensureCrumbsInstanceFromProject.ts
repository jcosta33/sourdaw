import { isCrumbsProjectRetirementPending } from '../../stores/crumbsProjectRetirement';
import { crumbsStore, defaultCrumbsState } from '../../stores/crumbsStore';
import { hydrateCrumbsStateFromProject } from '../hydrateCrumbsStateFromProject';

/**
 * Create a device's session entry, seeded from project truth when there is any.
 *
 * The hydrating replacement for `ensureInstance`. That mutator seeds the module
 * default unconditionally, so whichever of the panel and the engine build reached
 * it first won — and after a reload both of them reached it with an empty store, so
 * the default always won and the saved sample was overwritten before anything could
 * read it back.
 *
 * Idempotent, like `ensureInstance`: a device that already has a session entry keeps
 * it, so a later caller cannot roll a live edit back to the last committed chunk.
 * Seeding waits while a root retirement has not yet projected its incoming stores,
 * so a panel opened in that window cannot revive an outgoing sample.
 */
export function ensureCrumbsInstanceFromProject(deviceId: string): void {
    if (isCrumbsProjectRetirementPending()) {
        return;
    }

    const instances = crumbsStore.value ?? {};
    if (instances[deviceId]) {
        return;
    }

    crumbsStore.set({
        ...instances,
        [deviceId]: hydrateCrumbsStateFromProject(deviceId) ?? { ...defaultCrumbsState },
    });
}
