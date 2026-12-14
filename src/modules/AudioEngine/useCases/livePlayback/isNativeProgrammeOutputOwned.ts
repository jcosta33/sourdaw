import { hasLiveNativeGraphSession } from './hasLiveNativeGraphSession';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

/**
 * Whether the native programme owns its output, including temporary audition suppression.
 *
 * The native engine owns its output device itself: it opens the OS default
 * (`crates/daw-engine/src/device/cpal_backend.rs`) and offers no command to
 * move it, so while it is the audible carrier there is no route from this use
 * case to the device its mix is leaving through. A parked or shadowed session
 * sounds nothing — Web Audio is then the only audible carrier — so those
 * leave the selection free (#3643). Temporarily suppressing an audible
 * programme for audition never transfers that device ownership to Web Audio.
 */
export function isNativeProgrammeOutputOwned(): boolean {
    return (
        hasLiveNativeGraphSession() &&
        (nativeLiveGraphSession.audibleCarrier ||
            ((nativeLiveGraphSession.auditionOwner !== null || nativeLiveGraphSession.auditionOutputSuppressed) &&
                nativeLiveGraphSession.programmeCarrier))
    );
}
