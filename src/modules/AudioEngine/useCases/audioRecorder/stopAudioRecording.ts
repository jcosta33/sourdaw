import { stopAudioRecording as stopAudioRecordingRepo } from '../../repositories/audioRecorder/stopAudioRecording';

export function stopAudioRecording(gesture?: Parameters<typeof stopAudioRecordingRepo>[0]): Promise<void> {
    return stopAudioRecordingRepo(gesture);
}
