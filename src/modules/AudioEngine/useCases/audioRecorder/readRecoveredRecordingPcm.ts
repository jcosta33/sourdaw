import { readRecoveredRecordingPcm as readRecoveredRecordingPcmRepo } from '../../repositories/audioRecorder/readRecoveredRecordingPcm';
import { getAudioContext } from '../engineAccess/getAudioContext';

/** Decode float32 PCM for a recovered take into an `AudioBuffer` on the active audio context. */
export function readRecoveredRecordingPcm(
    take: Parameters<typeof readRecoveredRecordingPcmRepo>[0]
): ReturnType<typeof readRecoveredRecordingPcmRepo> {
    return readRecoveredRecordingPcmRepo(take, getAudioContext());
}
