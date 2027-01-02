import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { getSidechainTargetCapability } from '#/modules/AudioEngine/useCases';
import { type HandlerExecutionResult } from '#/utils/handlerContract';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { type ClapDetectorRoute } from '../../models/ClapDetectorRoute';
import { isSidechainTapPoint, sidechainRoutesMatch, type SidechainRoute } from '../../models/SidechainRoute';
import { type Vst3DetectorRoute } from '../../models/Vst3DetectorRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { getAllSidechainRoutes } from './getAllSidechainRoutes';
import { reconcileSidechainRouteRuntime } from './reconcileSidechainRouteRuntime';
import { writeClapDetectorRoute } from './writeClapDetectorRoute';
import { writeVst3DetectorRoute } from './writeVst3DetectorRoute';

function supportsStockRoute(
    route: SidechainRoute,
    capability: ReturnType<typeof getSidechainTargetCapability>
): boolean {
    if (!capability) {
        return false;
    }
    return (
        route.targetParameterId === capability.targetParameterId &&
        Boolean(route.id) &&
        Number.isFinite(route.gain) &&
        isSidechainTapPoint(route.tap)
    );
}

function resolveEligibleStockTracks(route: SidechainRoute): NonNullable<typeof trackStore.value>['tracks'] | null {
    if (route.sourceTrackId === route.targetTrackId) {
        return null;
    }

    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return null;
    }

    const sourceTrack = tracks.find((track) => track.id === route.sourceTrackId);
    const targetTrack = tracks.find((track) => track.id === route.targetTrackId);
    if (
        !sourceTrack ||
        !getTrackEligibility(sourceTrack.kind).acceptsRoutingEndpoint ||
        !targetTrack ||
        !getTrackEligibility(targetTrack.kind).acceptsRoutingEndpoint
    ) {
        return null;
    }

    const targetDevice = targetTrack.devices.find((device) => device.id === route.targetDeviceId);
    const capability = targetDevice ? getSidechainTargetCapability(targetDevice.type) : null;
    return supportsStockRoute(route, capability) ? tracks : null;
}

export function addSidechainRouteSnapshot(
    route: SidechainRoute | ClapDetectorRoute | Vst3DetectorRoute
): HandlerExecutionResult {
    if ('clapDetector' in route) {
        return writeClapDetectorRoute('add', route);
    }
    if ('vst3Detector' in route) {
        return writeVst3DetectorRoute('add', route);
    }

    const tracks = resolveEligibleStockTracks(route);
    const state = sidechainStore.value;
    if (!tracks || !state) {
        return { status: 'conflict' };
    }

    const routeWithSameId = state.routes.find((candidate) => candidate.id === route.id);
    if (routeWithSameId) {
        if (sidechainRoutesMatch(routeWithSameId, route)) {
            return { status: 'no-write' };
        }
        return { status: 'conflict' };
    }

    const duplicateKey = state.routes.some(
        (candidate) =>
            candidate.sourceTrackId === route.sourceTrackId && candidate.targetDeviceId === route.targetDeviceId
    );
    if (duplicateKey || state.clapDetectorRoute?.id === route.id || state.vst3DetectorRoute?.id === route.id) {
        return { status: 'conflict' };
    }

    if (
        wouldCreateRoutingCycle({
            sourceId: route.sourceTrackId,
            targetId: route.targetTrackId,
            tracks,
            sidechainRoutes: getAllSidechainRoutes('routing-edges'),
        })
    ) {
        return { status: 'conflict' };
    }

    sidechainStore.set({ ...state, routes: [...state.routes, route] });

    let commitEffectFinalized = false;
    let ambiguousCommitEffectFinalized = false;
    return {
        status: 'written',
        afterCommit: () => {
            if (commitEffectFinalized) {
                return;
            }
            reconcileSidechainRouteRuntime({
                sourceTrackId: route.sourceTrackId,
                targetDeviceId: route.targetDeviceId,
            });
            commitEffectFinalized = true;
        },
        afterAmbiguousCommit: () => {
            if (ambiguousCommitEffectFinalized) {
                return;
            }
            reconcileSidechainRouteRuntime({
                sourceTrackId: route.sourceTrackId,
                targetDeviceId: route.targetDeviceId,
            });
            ambiguousCommitEffectFinalized = true;
        },
    };
}
