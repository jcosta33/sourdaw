import { getTrackEligibility, type Track, trackStore } from '#/modules/Arrangement/stores';
import { wireSidechainRoute } from '#/modules/AudioEngine/useCases';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { SidechainCycleError } from '../../errors/RoutingErrors';
import { createSidechainRoute, DEFAULT_SIDECHAIN_TAP, type SidechainTapPoint } from '../../models/SidechainRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { getAllSidechainRoutes } from './getAllSidechainRoutes';

// FX-2: this guard used to walk sidechain routes alone, so it could not see a
// return path that ran through an output or a send — A keys B, B sends back to
// A was accepted as acyclic. It now shares the one detector the send and output
// mutators use, over all three edge relations.

export type AddSidechainRouteOptions = {
    targetParameterId?: string;
    tap?: SidechainTapPoint;
};

function resolveAddSidechainOptions(targetParameterIdOrOptions: string | AddSidechainRouteOptions): {
    targetParameterId: string;
    tap: SidechainTapPoint;
} {
    if (typeof targetParameterIdOrOptions === 'string') {
        return { targetParameterId: targetParameterIdOrOptions, tap: DEFAULT_SIDECHAIN_TAP };
    }
    return {
        targetParameterId: targetParameterIdOrOptions.targetParameterId ?? 'threshold',
        tap: targetParameterIdOrOptions.tap ?? DEFAULT_SIDECHAIN_TAP,
    };
}

function areSidechainEndpointsEligible(
    tracks: readonly Track[] | undefined,
    sourceTrackId: string,
    targetTrackId: string
): boolean {
    const sourceTrack = tracks?.find((track) => track.id === sourceTrackId);
    const targetTrack = tracks?.find((track) => track.id === targetTrackId);
    if (!sourceTrack || !getTrackEligibility(sourceTrack.kind).acceptsRoutingEndpoint) {
        return false;
    }
    return Boolean(targetTrack && getTrackEligibility(targetTrack.kind).acceptsRoutingEndpoint);
}

export function addSidechainRoute(
    sourceTrackId: string,
    targetTrackId: string,
    targetDeviceId: string,
    targetParameterIdOrOptions: string | AddSidechainRouteOptions = 'threshold'
): boolean {
    const { targetParameterId, tap } = resolveAddSidechainOptions(targetParameterIdOrOptions);
    const tracks = trackStore.value?.tracks;
    if (!areSidechainEndpointsEligible(tracks, sourceTrackId, targetTrackId)) {
        return false;
    }

    const state = sidechainStore.value;
    if (!state) {
        return false;
    }

    const exists = state.routes.some((r) => r.sourceTrackId === sourceTrackId && r.targetDeviceId === targetDeviceId);
    if (exists) {
        return false;
    }

    if (
        wouldCreateRoutingCycle({
            sourceId: sourceTrackId,
            targetId: targetTrackId,
            tracks: tracks ?? [],
            sidechainRoutes: getAllSidechainRoutes('routing-edges'),
        })
    ) {
        throw new SidechainCycleError(sourceTrackId, targetTrackId);
    }

    const route = createSidechainRoute(sourceTrackId, targetTrackId, targetDeviceId, targetParameterId, 1, tap);
    sidechainStore.set({ ...state, routes: [...state.routes, route] });

    wireSidechainRoute(sourceTrackId, targetTrackId, targetDeviceId, route.tap);
    return true;
}
