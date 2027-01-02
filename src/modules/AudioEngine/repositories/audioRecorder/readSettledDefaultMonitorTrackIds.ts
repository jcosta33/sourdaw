import { inputMonitoringSession } from './inputMonitoringSession';

export function readSettledDefaultMonitorTrackIds(): readonly string[] {
    const capture = inputMonitoringSession.captures.get(null);
    if (!capture?.monitorStream.getAudioTracks().some((track) => track.readyState === 'live')) {
        return [];
    }
    const trackIds: string[] = [];
    for (const [trackId, edge] of capture.monitorEdges) {
        if (edge.channelMode === 'stereo') {
            trackIds.push(trackId);
        }
    }
    return trackIds;
}
