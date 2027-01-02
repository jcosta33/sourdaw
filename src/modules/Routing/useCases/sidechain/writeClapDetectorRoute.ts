import { type HandlerExecutionResult } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { copyClapDetectorRoute, isClapDetectorRoute, type ClapDetectorRoute } from '../../models/ClapDetectorRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { canConnectHostedDetector } from './canConnectHostedDetector';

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
    if (state.vst3DetectorRoute) {
        return { status: 'conflict' };
    }
    if (state.clapDetectorRoute) {
        return { status: valuesEqual(state.clapDetectorRoute, route) ? 'no-write' : 'conflict' };
    }

    if (
        state.routes.some((candidate) => candidate.id === route.id) ||
        !canConnectHostedDetector(route, route.clapDetector.pluginId)
    ) {
        return { status: 'conflict' };
    }
    sidechainStore.set({ ...state, clapDetectorRoute: copyClapDetectorRoute(route) });
    return { status: 'written' };
}
