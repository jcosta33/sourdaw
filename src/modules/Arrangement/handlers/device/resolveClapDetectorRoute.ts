import { isSavedClapDetectorRoute } from '#/modules/Routing/stores';
import { type addSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import { type AppAction } from '#/utils/handlerContract';

type SidechainAction = Extract<AppAction, { type: 'addSidechainRoute' | 'removeSidechainRoute' }>;
type ClapRoute = Extract<Parameters<typeof addSidechainRouteSnapshot>[0], { clapDetector: unknown }>;

export function resolveClapDetectorRoute(action: SidechainAction): ClapRoute | null {
    const { payload } = action;
    if (
        payload.clapDetector === undefined ||
        payload.vst3Detector !== undefined ||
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
        clapDetector: payload.clapDetector,
    };
    if (!isSavedClapDetectorRoute(route)) {
        return null;
    }
    payload.routeId = route.id;
    return route;
}

export function describeClapDetectorRoute(action: SidechainAction) {
    const route = resolveClapDetectorRoute(action);
    const adding = action.type === 'addSidechainRoute';
    const label = adding ? 'Add CLAP detector route' : 'Remove CLAP detector route';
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
            clapDetector: route.clapDetector,
        },
    };
    return { label, inverseAction };
}
