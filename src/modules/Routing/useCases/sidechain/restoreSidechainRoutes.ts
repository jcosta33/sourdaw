import { resolveCapturedInsertionIndex } from '#/utils/resolveCapturedInsertionIndex';

import {
    isSidechainTapPoint,
    LEGACY_SIDECHAIN_TAP,
    type SidechainRoute,
    type SidechainTapPoint,
} from '../../models/SidechainRoute';
import { sidechainStore } from '../../stores/sidechainStore';

import { wireSidechainRoutes } from './wireSidechainRoutes';

type RestorableSidechainRoute = Readonly<Omit<SidechainRoute, 'tap'> & { tap?: SidechainTapPoint }>;

type RestoreSidechainRoutesOptions = {
    deferRuntimeEffect?: boolean;
    capturedRouteOrder?: readonly string[];
};

function copyRoute(route: RestorableSidechainRoute): SidechainRoute {
    return {
        id: route.id,
        sourceTrackId: route.sourceTrackId,
        targetTrackId: route.targetTrackId,
        targetDeviceId: route.targetDeviceId,
        targetParameterId: route.targetParameterId,
        gain: route.gain,
        tap: isSidechainTapPoint(route.tap) ? route.tap : LEGACY_SIDECHAIN_TAP,
    };
}

export function restoreSidechainRoutes(
    routes: readonly RestorableSidechainRoute[],
    options: RestoreSidechainRoutesOptions = {}
): () => void {
    const state = sidechainStore.value;
    if (!state) {
        return () => undefined;
    }

    const restored = [...state.routes];
    for (const route of routes) {
        if (
            !restored.some(({ id }) => id === route.id) &&
            state.clapDetectorRoute?.id !== route.id &&
            state.vst3DetectorRoute?.id !== route.id
        ) {
            const routeIds = restored.map(({ id }) => id);
            const index = resolveCapturedInsertionIndex(routeIds, route.id, options.capturedRouteOrder);
            restored.splice(index, 0, copyRoute(route));
        }
    }
    // Writing an unchanged list would add the slot to a document that never had one.
    if (restored.length !== state.routes.length) {
        sidechainStore.set({ ...state, routes: restored });
    }

    let runtimeEffectFinalized = false;
    function finalizeRuntimeEffect(): void {
        if (runtimeEffectFinalized) {
            return;
        }
        wireSidechainRoutes();
        runtimeEffectFinalized = true;
    }
    if (!options.deferRuntimeEffect) {
        finalizeRuntimeEffect();
    }
    return finalizeRuntimeEffect;
}
