import { activeRecording, touchActive } from './recordingSessionState';
import { releaseTouchAutomation } from './releaseTouchAutomation';

/**
 * End every still-held Touch gesture on a track. Switching out of Touch leaves
 * the fader surfaces gating their release on the current mode, so the gesture
 * must finalize at the transition while it still remembers it began in Touch.
 */
export function releaseTouchAutomationForTrack(trackId: string): void {
    for (const [key, session] of activeRecording) {
        if (session.trackId === trackId && session.touchGesture === true && touchActive.has(key)) {
            releaseTouchAutomation(trackId, session.parameterId, undefined, key);
        }
    }
}
