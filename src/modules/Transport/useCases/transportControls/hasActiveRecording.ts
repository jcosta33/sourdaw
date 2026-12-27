import { activeRecordingRef } from '#/modules/Arrangement/stores';

import { getTransportState } from '../../repositories/transport/getTransportState';

import { recordingLifecycle } from './recordingLifecycle';

/**
 * True when a recording is actively capturing, waiting on a start/count-in, or
 * still holds open provisional clips or overdub targets.
 *
 * Deliberately excludes `recordingLifecycle.isClosingRecording()` so an
 * already-stopped audio flush (`Fork during flush`) is not treated as an active
 * recording to stop again.
 */
export function hasActiveRecording(): boolean {
    if (getTransportState()?.isRecording === true) {
        return true;
    }
    if (recordingLifecycle.hasPendingRecordingStart()) {
        return true;
    }
    return activeRecordingRef.current.length > 0 || activeRecordingRef.overdubTargets.length > 0;
}
