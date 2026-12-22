import { getTransportState } from '../../repositories/transport/getTransportState';
import { readRecordingEngaged } from '../../stores/readRecordingEngaged';

import { hasArmedTakeTarget } from './hasArmedTakeTarget';
import { isPunchRegionArmed } from './isPunchRegionArmed';

/**
 * Whether seeking now would cost the musician a take: one is recording, starting or closing,
 * or playback is rolling towards an automatic punch-in that a seek could skip or restart.
 */
export function seekWouldEndTake(): boolean {
    if (readRecordingEngaged()) {
        return true;
    }
    const transport = getTransportState();
    return transport?.isPlaying === true && isPunchRegionArmed(transport) && hasArmedTakeTarget();
}
