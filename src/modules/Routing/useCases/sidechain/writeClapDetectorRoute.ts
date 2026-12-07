import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { type HandlerExecutionResult } from '#/utils/handlerContract';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';
import { valuesEqual } from '#/utils/structuralEquality';

import { copyClapDetectorRoute, isClapDetectorRoute, type ClapDetectorRoute } from '../../models/ClapDetectorRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { getAllSidechainRoutes } from './getAllSidechainRoutes';

export function writeClapDetectorRoute(operation: 'add' | 'remove', route: ClapDetectorRoute): HandlerExecutionResult {
    const state = sidechainStore.value;
    if (!state || !isClapDetectorRoute(route)) {
        return { status: 'conflict' };
    }
    if (operation === 'remove') {
        if (!valuesEqual(state.clapDetectorRoute, route)) {
            return { status: 'conflict' };
        }
        sidechainStore.set({ routes: state.routes });
        return { status: 'written' };
    }
    if (state.clapDetectorRoute) {
        return { status: valuesEqual(state.clapDetectorRoute, route) ? 'no-write' : 'conflict' };
    }

    const tracks = trackStore.value?.tracks;
    const source = tracks?.find((track) => track.id === route.sourceTrackId);
    const target = tracks?.find((track) => track.id === route.targetTrackId);
    const device = target?.devices.find((candidate) => candidate.id === route.targetDeviceId);
    if (
        !tracks ||
        !source ||
        !getTrackEligibility(source.kind).acceptsRoutingEndpoint ||
        !target ||
        !getTrackEligibility(target.kind).acceptsRoutingEndpoint ||
        device?.type !== 'external-plugin' ||
        device.externalPluginId !== route.clapDetector.pluginId ||
        state.routes.some((candidate) => candidate.id === route.id) ||
        wouldCreateRoutingCycle({
            sourceId: route.sourceTrackId,
            targetId: route.targetTrackId,
            tracks,
            sidechainRoutes: getAllSidechainRoutes('routing-edges'),
        })
    ) {
        return { status: 'conflict' };
    }
    sidechainStore.set({ ...state, clapDetectorRoute: copyClapDetectorRoute(route) });
    return { status: 'written' };
}
