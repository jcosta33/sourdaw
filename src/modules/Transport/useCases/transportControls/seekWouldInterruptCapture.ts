import { isWritingAutomation } from '#/modules/Automation/useCases';

import { loopStationCapturePort } from '../../ports/loopStationCapturePort';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { readRecordingEngaged } from '../../stores/readRecordingEngaged';

import { hasArmedTakeTarget } from './hasArmedTakeTarget';
import { isPunchRegionArmed } from './isPunchRegionArmed';

/**
 * Whether seeking now would cost the musician something being captured. Capture is a take that
 * is recording, starting or closing (count-in and pre-roll included), a Loop Station recording,
 * and, while playback rolls, automation being written or an armed automatic punch-in that a seek
 * could skip or restart.
 */
export function seekWouldInterruptCapture(): boolean {
    if (readRecordingEngaged() || loopStationCapturePort.read('seekWouldInterruptCapture').isRecordingEngaged()) {
        return true;
    }
    const transport = getTransportState();
    if (transport?.isPlaying !== true) {
        return false;
    }
    return isWritingAutomation() || (isPunchRegionArmed(transport) && hasArmedTakeTarget());
}
