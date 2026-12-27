import { type Track } from '#/modules/Arrangement/stores';

import { deriveAutoMonitorEdge } from '../audioRecorder/deriveAutoInputMonitoring';

export function isTrackInputMonitoringActive(
    track: Pick<Track, 'id' | 'kind' | 'inputMonitoring' | 'armed'>,
    transport: { isPlaying: boolean; isRecording: boolean },
    activeMonitorIds: ReadonlySet<string>
): boolean {
    if (activeMonitorIds.has(track.id) || track.inputMonitoring === 'on') {
        return true;
    }
    return (
        track.kind === 'audio' &&
        deriveAutoMonitorEdge({
            inputMonitoring: track.inputMonitoring,
            armed: track.armed,
            isPlaying: transport.isPlaying,
            isRecording: transport.isRecording,
        }) === 'open'
    );
}
