import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { getEngineState, unwireSidechainRoute, wireSidechainRoute } from '#/modules/AudioEngine/useCases';

import { copyClapDetectorRoute, type ClapDetectorRoute } from '../../models/ClapDetectorRoute';
import {
    isSidechainTapPoint,
    LEGACY_SIDECHAIN_TAP,
    type SidechainRoute,
    type SidechainTapPoint,
} from '../../models/SidechainRoute';
import { copyVst3DetectorRoute, type Vst3DetectorRoute } from '../../models/Vst3DetectorRoute';
import { sidechainStore, type SidechainStoreState } from '../../stores/sidechainStore';

/**
 * Result of {@link setSidechainRoutes}. The store (project truth) is always
 * updated; `wiredLive` reports whether the engine could apply the wiring now.
 * When `false`, the engine was not ready (fallback / pre-init) and has queued
 * the routes for replay once it recovers — so the caller can surface a
 * recoverable state instead of assuming the live graph matches the store.
 */
export type SetSidechainRoutesResult = {
    wiredLive: boolean;
};

type InputSidechainRoute = Omit<SidechainRoute, 'tap'> & { tap?: SidechainTapPoint };

export function setSidechainRoutes(
    routes: readonly InputSidechainRoute[],
    hostedDetectorRoute?: ClapDetectorRoute | Vst3DetectorRoute
): SetSidechainRoutesResult {
    const state = sidechainStore.value;
    if (state) {
        for (const route of state.routes) {
            unwireSidechainRoute(route.sourceTrackId, route.targetDeviceId);
        }
    }

    const tracks = trackStore.value?.tracks;
    const eligibleRoutes: SidechainRoute[] = routes
        .filter((route) => {
            const sourceTrack = tracks?.find((track) => track.id === route.sourceTrackId);
            const targetTrack = tracks?.find((track) => track.id === route.targetTrackId);
            if (sourceTrack && !getTrackEligibility(sourceTrack.kind).acceptsRoutingEndpoint) {
                return false;
            }
            if (targetTrack && !getTrackEligibility(targetTrack.kind).acceptsRoutingEndpoint) {
                return false;
            }
            return true;
        })
        .map((route) => ({
            ...route,
            tap: isSidechainTapPoint(route.tap) ? route.tap : LEGACY_SIDECHAIN_TAP,
        }));

    const next: SidechainStoreState = { routes: eligibleRoutes };
    if (hostedDetectorRoute) {
        if ('vst3Detector' in hostedDetectorRoute) {
            next.vst3DetectorRoute = copyVst3DetectorRoute(hostedDetectorRoute);
        } else {
            next.clapDetectorRoute = copyClapDetectorRoute(hostedDetectorRoute);
        }
    }
    sidechainStore.set(next);

    // Issue the wiring regardless of engine readiness: when the engine is in
    // fallback mode it now queues each route for replay rather than dropping it,
    // so the request is never silently lost. We report whether it was applied
    // live so the caller has visibility into the deferred (recoverable) state.
    const wiredLive = getEngineState().isReady;
    for (const route of eligibleRoutes) {
        wireSidechainRoute(route.sourceTrackId, route.targetTrackId, route.targetDeviceId, route.tap);
    }

    return { wiredLive };
}
