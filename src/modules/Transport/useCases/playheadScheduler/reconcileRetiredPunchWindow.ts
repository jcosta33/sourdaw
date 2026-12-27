import { isPunchRegionArmed } from '../transportControls/isPunchRegionArmed';

import { schedulerSession } from './schedulerSession';

import type { TransportState } from '../../models/TransportState';

type PunchTransport = Pick<TransportState, 'punchInEnabled' | 'isRecording' | 'punchInBeat' | 'punchOutBeat'>;

type ReconcileRetiredPunchWindowInput = {
    current: PunchTransport;
    punchScanBeat: number;
    lateWrap: boolean;
    jumpToPosition: number | null;
    completedSeam: unknown;
    completedPendingSeam: boolean;
};

/**
 * Clears a retired automatic-punch latch once playback leaves the punch window,
 * disarms punch, or re-enters a pass (wrap/jump/seam), so a settled punch
 * recording does not immediately re-open mid-pass while the next pass can.
 */
export function reconcileRetiredPunchWindow({
    current,
    punchScanBeat,
    lateWrap,
    jumpToPosition,
    completedSeam,
    completedPendingSeam,
}: ReconcileRetiredPunchWindowInput): void {
    const reenteredPass = lateWrap || jumpToPosition !== null || completedSeam !== null || completedPendingSeam;
    if (
        schedulerSession.punchRecordingActive &&
        schedulerSession.automaticPunch === null &&
        !current.isRecording &&
        (reenteredPass ||
            !isPunchRegionArmed(current) ||
            punchScanBeat < current.punchInBeat ||
            punchScanBeat >= current.punchOutBeat)
    ) {
        schedulerSession.punchRecordingActive = false;
    }
}
