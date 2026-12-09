import { trackStore } from '#/modules/Arrangement/stores';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import { describeClapAuxReturnPairRefusal, getClapAuxReturns } from '../../stores/clapAuxReturnStore';
import { sidechainStore } from '../../stores/sidechainStore';

import { getClapAuxReturn } from './getClapAuxReturn';

export function describeClapAuxReturnEndpointRefusal(route: ClapAuxReturn, routes?: ClapAuxReturn[]): string | null {
    const replaced = routes ? null : getClapAuxReturn(route.busId, { replaceMissingSingleton: true });
    const remaining = routes ?? getClapAuxReturns().filter((other) => other.busId !== replaced?.busId);
    const pairRefusal = describeClapAuxReturnPairRefusal(route, remaining);
    if (pairRefusal) {
        return pairRefusal;
    }
    const tracks = trackStore.value?.tracks ?? [];
    const source = tracks.find(
        (track) => track.id === route.sourceTrackId && track.kind !== 'bus' && track.kind !== 'master'
    );
    const device = source?.devices.find((candidate) => candidate.id === route.deviceId);
    if (!device?.externalInstanceId || device.externalPluginId !== route.pluginId) {
        return 'The CLAP instrument is unavailable on its source track.';
    }
    if (!tracks.some((track) => track.id === route.busId && track.kind === 'bus')) {
        return 'The receiving Bus is unavailable.';
    }
    if (
        wouldCreateRoutingCycle({
            sourceId: route.sourceTrackId,
            targetId: route.busId,
            tracks,
            sidechainRoutes: sidechainStore.value?.routes ?? [],
        })
    ) {
        return 'This auxiliary return would create a routing cycle.';
    }
    return null;
}
