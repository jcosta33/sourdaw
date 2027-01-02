import { type HandlerExecutionResult } from '#/utils/handlerContract';

import { type ClapDetectorRoute } from '../../models/ClapDetectorRoute';
import { sidechainRoutesMatch, type SidechainRoute } from '../../models/SidechainRoute';
import { type Vst3DetectorRoute } from '../../models/Vst3DetectorRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { reconcileSidechainRouteRuntime } from './reconcileSidechainRouteRuntime';
import { writeClapDetectorRoute } from './writeClapDetectorRoute';
import { writeVst3DetectorRoute } from './writeVst3DetectorRoute';

export function removeSidechainRouteSnapshot(
    route: SidechainRoute | ClapDetectorRoute | Vst3DetectorRoute
): HandlerExecutionResult {
    if ('clapDetector' in route) {
        return writeClapDetectorRoute('remove', route);
    }
    if ('vst3Detector' in route) {
        return writeVst3DetectorRoute('remove', route);
    }
    const state = sidechainStore.value;
    if (!state) {
        return { status: 'conflict' };
    }

    const durableRoute = state.routes.find((candidate) => candidate.id === route.id);
    if (!durableRoute || !sidechainRoutesMatch(durableRoute, route)) {
        return { status: 'conflict' };
    }

    sidechainStore.set({
        ...state,
        routes: state.routes.filter((candidate) => candidate.id !== route.id),
    });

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
