import { type ClapAuxReturn } from '../events/routingAppActions';

export function clapAuxReturnKey(route: ClapAuxReturn | null | undefined): string {
    return JSON.stringify(
        route ? [route.sourceTrackId, route.deviceId, route.pluginId, route.direction, route.portId, route.busId] : null
    );
}
