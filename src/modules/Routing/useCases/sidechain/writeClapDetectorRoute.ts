import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { type HandlerExecutionResult } from '#/utils/handlerContract';
import { isClipCompatibleWithTrackKind } from '#/utils/isClipCompatibleWithTrackKind';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';
import { valuesEqual } from '#/utils/structuralEquality';

import { copyClapDetectorRoute, isClapDetectorRoute, type ClapDetectorRoute } from '../../models/ClapDetectorRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { getAllSidechainRoutes } from './getAllSidechainRoutes';

function canConnectClapDetector(route: ClapDetectorRoute): boolean {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return false;
    }
    const source = tracks.find((track) => track.id === route.sourceTrackId);
    // The start binds the key source only while the topology schedules its audio
    // clips, and only an audio track can hold that clip kind.
    if (
        !source ||
        !getTrackEligibility(source.kind).acceptsRoutingEndpoint ||
        !isClipCompatibleWithTrackKind('audio', source.kind)
    ) {
        return false;
    }
    const target = tracks.find((track) => track.id === route.targetTrackId);
    if (!target || !getTrackEligibility(target.kind).acceptsRoutingEndpoint) {
        return false;
    }
    const device = target.devices.find((candidate) => candidate.id === route.targetDeviceId);
    if (device?.type !== 'external-plugin' || device.externalPluginId !== route.clapDetector.pluginId) {
        return false;
    }
    return !wouldCreateRoutingCycle({
        sourceId: route.sourceTrackId,
        targetId: route.targetTrackId,
        tracks,
        sidechainRoutes: getAllSidechainRoutes('routing-edges'),
    });
}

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

    if (state.routes.some((candidate) => candidate.id === route.id) || !canConnectClapDetector(route)) {
        return { status: 'conflict' };
    }
    sidechainStore.set({ ...state, clapDetectorRoute: copyClapDetectorRoute(route) });
    return { status: 'written' };
}
