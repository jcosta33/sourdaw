import { trackStore } from '#/modules/Arrangement/stores';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import { describeClapAuxReturnPairRefusal, getClapAuxReturns } from '../../stores/clapAuxReturnStore';
import { getAllSidechainRoutes } from '../sidechain/getAllSidechainRoutes';

import { getClapAuxReturn } from './getClapAuxReturn';

function remainingClapAuxReturns(busId: string, projected?: ClapAuxReturn[]): ClapAuxReturn[] {
    if (projected) {
        return projected;
    }
    const replaced = getClapAuxReturn(busId, { replaceMissingSingleton: true });
    return getClapAuxReturns().filter((other) => other.busId !== replaced?.busId);
}

export function describeClapAuxReturnEndpointRefusal(route: ClapAuxReturn, routes?: ClapAuxReturn[]): string | null {
    const pairRefusal = describeClapAuxReturnPairRefusal(route, remainingClapAuxReturns(route.busId, routes));
    if (pairRefusal) {
        return pairRefusal;
    }
    const tracks = trackStore.value?.tracks ?? [];
    const source = tracks.find(
        (track) => track.id === route.sourceTrackId && track.kind !== 'bus' && track.kind !== 'master'
    );
    const device = source?.devices.find((candidate) => candidate.id === route.deviceId);
    if (!device?.externalInstanceId || device.externalPluginId !== route.pluginId) {
        return 'portName' in route
            ? 'The VST3 instrument is unavailable on its source track.'
            : 'The CLAP instrument is unavailable on its source track.';
    }
    if (!tracks.some((track) => track.id === route.busId && track.kind === 'bus')) {
        return 'The receiving Bus is unavailable.';
    }
    if (
        wouldCreateRoutingCycle({
            sourceId: route.sourceTrackId,
            targetId: route.busId,
            tracks,
            sidechainRoutes: getAllSidechainRoutes('routing-edges'),
        })
    ) {
        return 'This auxiliary return would create a routing cycle.';
    }
    return null;
}
