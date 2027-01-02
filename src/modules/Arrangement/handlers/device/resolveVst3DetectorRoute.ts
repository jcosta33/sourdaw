import { isSavedVst3DetectorRoute } from '#/modules/Routing/stores';
import { type addSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { type AppAction } from '#/utils/handlerContract';

type SidechainAction = Extract<AppAction, { type: 'addSidechainRoute' | 'removeSidechainRoute' }>;
type Vst3Route = Extract<Parameters<typeof addSidechainRouteSnapshot>[0], { vst3Detector: unknown }>;

export function resolveVst3DetectorRoute(action: SidechainAction): Vst3Route | null {
    const { payload } = action;
    if (
        payload.vst3Detector === undefined ||
        payload.clapDetector !== undefined ||
        payload.targetParameterId !== undefined ||
        payload.gain !== undefined
    ) {
        return null;
    }
    const id =
        payload.routeId ?? (action.type === 'addSidechainRoute' ? `sidechain-${crypto.randomUUID()}` : undefined);
    const route = {
        id,
        sourceTrackId: payload.sourceTrackId,
        targetTrackId: payload.targetTrackId,
        targetDeviceId: payload.targetDeviceId,
        vst3Detector: payload.vst3Detector,
    };
    if (!isSavedVst3DetectorRoute(route)) {
        return null;
    }
    payload.routeId = route.id;
    return route;
}

export function describeVst3DetectorRoute(action: SidechainAction) {
    const route = resolveVst3DetectorRoute(action);
    const adding = action.type === 'addSidechainRoute';
    const label = adding ? 'Add VST3 detector route' : 'Remove VST3 detector route';
    if (route === null) {
        return { label, inverseAction: null };
    }
    const inverseAction: SidechainAction = {
        type: adding ? 'removeSidechainRoute' : 'addSidechainRoute',
        payload: {
            routeId: route.id,
            sourceTrackId: route.sourceTrackId,
            targetTrackId: route.targetTrackId,
            targetDeviceId: route.targetDeviceId,
            vst3Detector: route.vst3Detector,
        },
    };
    return { label, inverseAction };
}
