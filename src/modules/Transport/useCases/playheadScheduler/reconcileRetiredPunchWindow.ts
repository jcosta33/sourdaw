import { isPunchRegionArmed } from '../transportControls/isPunchRegionArmed';

import { schedulerSession } from './schedulerSession';

import type { TransportState } from '../../models/TransportState';

type PunchTransport = Pick<TransportState, 'punchInEnabled' | 'isRecording' | 'punchInBeat' | 'punchOutBeat'>;

/**
 * Clears a retired automatic-punch latch once playback leaves the punch window
 * or punch is disarmed, so a settled punch recording does not immediately
 * re-open mid-pass while a later pass into the region can punch in again.
 */
export function reconcileRetiredPunchWindow(transport: PunchTransport, scanBeat: number): void {
    if (
        schedulerSession.punchRecordingActive &&
        schedulerSession.automaticPunch === null &&
        !transport.isRecording &&
        (!isPunchRegionArmed(transport) || scanBeat < transport.punchInBeat || scanBeat >= transport.punchOutBeat)
    ) {
        schedulerSession.punchRecordingActive = false;
    }
}
