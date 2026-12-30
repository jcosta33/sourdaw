import { pendingAutoMatch } from './autoMatchState';
import { findRecordingLaneId } from './findRecordingLaneId';
import { finishGainWriteSession } from './finishGainWriteSession';
import { flushPendingPoints } from './flushPendingPoints';
import { makeKey } from './makeKey';
import { activeRecording, touchActive } from './recordingSessionState';
import { retireRecordingSession } from './retireRecordingSession';
import { withdrawWithheldTouchAutomation } from './withdrawWithheldTouchAutomation';

export function releaseTouchAutomation(
    trackId: string,
    parameterId: string,
    recordingOwner?: symbol,
    recordingKey?: string
): void {
    const controlKey = makeKey(trackId, parameterId);
    const key = recordingKey ?? controlKey;
    const session = activeRecording.get(key);
    if (recordingOwner !== undefined && session?.recordingOwner !== recordingOwner) {
        return;
    }
    if (finishGainWriteSession(key)) {
        return;
    }
    withdrawWithheldTouchAutomation(key, recordingOwner);
    if (session?.lanePin && !findRecordingLaneId(session)) {
        retireRecordingSession(key);
        return;
    }
    touchActive.delete(key);
    flushPendingPoints(key, true);

    // Disarm latch: latch's `isRecordingAutomation` stays true while
    // `session.lastValue !== null`, so without this the lane keeps being
    // skipped by applyAutomation after release and the engine drifts off the
    // recorded curve until stop. Clearing lastValue ends the recording window.
    if (session) {
        // Arm the AutoMatch glide before clearing lastValue — it is the
        // value the control held at release, and the point the parameter must
        // glide back to the underlying automation *from*. Without this the next
        // applyAutomation hands the parameter straight back to the curve and the
        // value can step.
        if (session.lastValue !== null) {
            pendingAutoMatch.set(controlKey, { releasedValue: session.lastValue, startedAtSeconds: null });
        }
        session.lastValue = null;
    }
}
