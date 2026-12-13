import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';

import { startAudioRecording as startAudioRecordingRepo } from '../../repositories/audioRecorder/recording';
import { getSelectedInputId } from '../audioDeviceSelection/getSelectedInputId';
import { startInputMonitoring } from '../audioRecorder/startInputMonitoring';
import { stopTrackInputMonitoring } from '../audioRecorder/stopTrackInputMonitoring';

export async function startAudioRecording(
    trackId: string,
    onTerminal: Parameters<typeof startAudioRecordingRepo>[1],
    inputId?: string | null,
    onCaptureClock?: Parameters<typeof startAudioRecordingRepo>[3],
    hasBrowserStopClock?: Parameters<typeof startAudioRecordingRepo>[4]
): Promise<boolean> {
    const selectedInputId = inputId === undefined ? getSelectedInputId() : inputId;
    let admitted: boolean;
    if (hasBrowserStopClock !== undefined) {
        admitted = await startAudioRecordingRepo(
            trackId,
            onTerminal,
            selectedInputId,
            onCaptureClock,
            hasBrowserStopClock
        );
    } else if (onCaptureClock !== undefined) {
        admitted = await startAudioRecordingRepo(trackId, onTerminal, selectedInputId, onCaptureClock);
    } else {
        admitted = await startAudioRecordingRepo(trackId, onTerminal, selectedInputId);
    }
    if (!admitted) {
        return false;
    }
    // The session is already recording; a caller told it failed would retire
    // a take whose capture is still running and lose its audio.
    try {
        engageModeListeningPath(trackId, selectedInputId);
    } catch (error) {
        logger.error(new Error(`Failed to engage the recording listening path on track ${trackId}`, { cause: error }));
    }
    return true;
}

/**
 * The recording session captures silently: it never feeds the strip itself.
 * The monitor repository alone owns listening edges, so the take hears exactly
 * one intentional path — the musician's own monitor edge when it exists, one
 * opened here for On otherwise. Auto belongs to its owner, which follows arm
 * and transport state, so recording admission leaves it alone. Off tears any
 * stray edge down so software monitoring stays suppressed while capture
 * continues. The mode is read after admission so a flip made while the
 * microphone grant was pending wins.
 */
function engageModeListeningPath(trackId: string, inputId: string | null): void {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (track?.inputMonitoring === 'auto') {
        return;
    }
    if (track?.inputMonitoring === 'on') {
        void startInputMonitoring(trackId, inputId);
        return;
    }
    stopTrackInputMonitoring(trackId);
}
