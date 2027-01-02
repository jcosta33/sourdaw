import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { isClipCompatibleWithTrackKind } from '#/utils/isClipCompatibleWithTrackKind';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { getAllSidechainRoutes } from './getAllSidechainRoutes';

type HostedDetectorEndpoint = Readonly<{
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
}>;

export function canConnectHostedDetector(route: HostedDetectorEndpoint, pluginId: string): boolean {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return false;
    }
    const source = tracks.find((track) => track.id === route.sourceTrackId);
    // The start binds the key source only while the topology schedules its audio
    // clips, and only an audio track can hold that clip kind.
    if (
        !source ||
        !getTrackEligibility(source.kind).acceptsRoutingEndpoint ||
        !isClipCompatibleWithTrackKind('audio', source.kind)
    ) {
        return false;
    }
    const target = tracks.find((track) => track.id === route.targetTrackId);
    if (!target || !getTrackEligibility(target.kind).acceptsRoutingEndpoint) {
        return false;
    }
    const device = target.devices.find((candidate) => candidate.id === route.targetDeviceId);
    if (device?.type !== 'external-plugin' || device.externalPluginId !== pluginId) {
        return false;
    }
    return !wouldCreateRoutingCycle({
        sourceId: route.sourceTrackId,
        targetId: route.targetTrackId,
        tracks,
        sidechainRoutes: getAllSidechainRoutes('routing-edges'),
    });
}
