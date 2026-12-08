import { trackStore } from '#/modules/Arrangement/stores';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import { clapAuxReturnStore } from '../../stores/clapAuxReturnStore';
import { sidechainStore } from '../../stores/sidechainStore';

export function getClapAuxReturn(): ClapAuxReturn | null {
    return clapAuxReturnStore.value?.route ?? null;
}

export function restoreClapAuxReturnFromProject(route: ClapAuxReturn | null): void {
    clapAuxReturnStore.set({ route });
}

export function describeClapAuxReturnEndpointRefusal(route: ClapAuxReturn): string | null {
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
