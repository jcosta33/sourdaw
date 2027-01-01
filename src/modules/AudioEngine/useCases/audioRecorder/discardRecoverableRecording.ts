import { discardRecoverableRecording as discardRecoverableRecordingRepo } from '../../repositories/audioRecorder/discardRecoverableRecording';

/** Discard a recovered take's OPFS PCM and metadata files if not locked by an active session. */
export function discardRecoverableRecording(
    takeId: Parameters<typeof discardRecoverableRecordingRepo>[0]
): ReturnType<typeof discardRecoverableRecordingRepo> {
    return discardRecoverableRecordingRepo(takeId);
}
