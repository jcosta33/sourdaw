import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { getTrackStrip, setSend as setSendEngine } from '#/modules/AudioEngine/useCases';

import { sendTargetStripProjection } from './sendTargetStripProjection';

export function setSend(sourceTrackId: string, busId: string, level: number, preFader = false): void {
    const tracks = trackStore.value?.tracks;
    const sourceTrack = tracks?.find((track) => track.id === sourceTrackId);
    const targetTrack = tracks?.find((track) => track.id === busId);
    if (sourceTrack && !getTrackEligibility(sourceTrack.kind).acceptsRoutingEndpoint) {
        return;
    }
    if (targetTrack && !getTrackEligibility(targetTrack.kind).acceptsRoutingEndpoint) {
        return;
    }
    sendTargetStripProjection.ensureTargetStrip(sourceTrackId, busId, 'Routing/useCases.setSend');
    if (getTrackStrip(busId) === undefined) {
        return;
    }
    setSendEngine(sourceTrackId, busId, level, preFader);
}
