import { releasePreparedAudioRecording as releasePreparedAudioRecordingRepo } from '../../repositories/audioRecorder/releasePreparedAudioRecording';

export function releasePreparedAudioRecording(trackId?: string): void {
    releasePreparedAudioRecordingRepo(trackId);
}
