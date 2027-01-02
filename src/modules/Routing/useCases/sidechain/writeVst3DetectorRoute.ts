import { type HandlerExecutionResult } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { copyVst3DetectorRoute, isVst3DetectorRoute, type Vst3DetectorRoute } from '../../models/Vst3DetectorRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { canConnectHostedDetector } from './canConnectHostedDetector';

export function writeVst3DetectorRoute(operation: 'add' | 'remove', route: Vst3DetectorRoute): HandlerExecutionResult {
    const state = sidechainStore.value;
    if (!state || !isVst3DetectorRoute(route)) {
        return { status: 'conflict' };
    }
    if (operation === 'remove') {
        if (!valuesEqual(state.vst3DetectorRoute, route)) {
            return { status: 'conflict' };
        }
        sidechainStore.set({ routes: state.routes });
        return { status: 'written' };
    }
    if (state.clapDetectorRoute) {
        return { status: 'conflict' };
    }
    if (state.vst3DetectorRoute) {
        return { status: valuesEqual(state.vst3DetectorRoute, route) ? 'no-write' : 'conflict' };
    }

    if (
        state.routes.some((candidate) => candidate.id === route.id) ||
        !canConnectHostedDetector(route, route.vst3Detector.pluginId)
    ) {
        return { status: 'conflict' };
    }
    sidechainStore.set({ ...state, vst3DetectorRoute: copyVst3DetectorRoute(route) });
    return { status: 'written' };
}
