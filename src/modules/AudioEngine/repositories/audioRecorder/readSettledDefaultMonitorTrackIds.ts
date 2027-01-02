import { inputMonitoringSession } from './inputMonitoringSession';

export function readSettledDefaultMonitorTrackIds(): readonly string[] {
    const capture = inputMonitoringSession.captures.get(null);
    if (!capture?.monitorStream.getAudioTracks().some((track) => track.readyState === 'live')) {
        return [];
    }
    return [...capture.monitorEdges.entries()]
        .filter(([, edge]) => edge.channelMode === 'stereo')
        .map(([trackId]) => trackId);
}
