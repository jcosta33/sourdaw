import { type RoutingCycleSidechainRoute } from '#/utils/routingCycle';

import { type SidechainRoute } from '../../models/SidechainRoute';
import { sidechainStore } from '../../stores/sidechainStore';

export function getAllSidechainRoutes(scope: 'routing-edges'): readonly RoutingCycleSidechainRoute[];
export function getAllSidechainRoutes(): SidechainRoute[];
export function getAllSidechainRoutes(scope?: 'routing-edges'): readonly RoutingCycleSidechainRoute[] {
    const state = sidechainStore.value;
    if (!state) {
        return [];
    }
    if (scope === 'routing-edges') {
        const hosted = state.clapDetectorRoute ?? state.vst3DetectorRoute;
        return hosted ? [...state.routes, hosted] : state.routes;
    }
    return state.routes;
}
