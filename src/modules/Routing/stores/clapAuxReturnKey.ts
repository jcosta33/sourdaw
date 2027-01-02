import { type ClapAuxReturn } from '../events/routingAppActions';

export function clapAuxReturnKey(route: ClapAuxReturn | null | undefined): string {
    if (!route) {
        return 'null';
    }
    if ('portName' in route) {
        return JSON.stringify([
            route.sourceTrackId,
            route.deviceId,
            route.pluginId,
            route.direction,
            'vst3',
            route.portName,
            route.busId,
        ]);
    }
    return JSON.stringify([
        route.sourceTrackId,
        route.deviceId,
        route.pluginId,
        route.direction,
        route.portId,
        route.busId,
    ]);
}
