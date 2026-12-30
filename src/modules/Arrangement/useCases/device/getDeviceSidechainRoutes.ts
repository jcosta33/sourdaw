import { getAllSidechainRoutes } from '#/modules/Routing/useCases';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';

export function getDeviceSidechainRoutes(deviceId: string): SidechainRouteSnapshot[] {
    return structuredClone(
        getAllSidechainRoutes()
            .filter((route) => route.targetDeviceId === deviceId)
            .toSorted((left, right) => left.id.localeCompare(right.id))
    );
}
