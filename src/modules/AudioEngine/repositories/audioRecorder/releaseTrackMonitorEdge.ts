import { runAllEffects } from '#/utils/runEffects';

import { parseAudioInputSelection } from '../../models/AudioInputSelection';

import { inputMonitoringSession, monitorOwnersFor, type MonitorCaptureKey } from './inputMonitoringSession';
import { releaseMonitorCapture } from './releaseMonitorCapture';

/**
 * Removes one track's listening edge and its ownership of the key it monitors.
 *
 * The capture of that key stays live while any other track still owns an edge
 * on it, and only the last owner releases the stream. A still-pending
 * acquisition keeps its request in flight instead of being orphaned: losing one
 * owner is not proof the key is unwanted, and a superseded grant is decided at
 * settlement, where no owner remains by definition.
 */
export function releaseTrackMonitorEdge(trackId: string, key: MonitorCaptureKey): void {
    const deviceKey = parseAudioInputSelection(key).deviceId;
    const capture = inputMonitoringSession.captures.get(deviceKey);
    if (!capture) {
        return;
    }
    const edge = capture.monitorEdges.get(trackId);
    if (edge !== undefined) {
        capture.monitorEdges.delete(trackId);
    }
    runAllEffects([
        () => {
            edge?.disconnect();
        },
        () => {
            if (monitorOwnersFor(deviceKey).size === 0) {
                releaseMonitorCapture(deviceKey);
            }
        },
    ]);
}
