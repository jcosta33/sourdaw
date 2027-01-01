import { MAX_MOD_ASSIGNMENTS } from '../../models/BacteriaModulationIds';

/** Why no route can be added, or null while the table has room. */
export function routesFullReason(routeCount: number): string | null {
    return routeCount >= MAX_MOD_ASSIGNMENTS ? `All ${MAX_MOD_ASSIGNMENTS} routes are in use` : null;
}
