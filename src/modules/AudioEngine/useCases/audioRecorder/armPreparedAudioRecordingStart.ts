import { armPreparedAudioRecordingStart as armPreparedAudioRecordingStartRepo } from '../../repositories/audioRecorder/armPreparedAudioRecordingStart';

export function armPreparedAudioRecordingStart(trackId: string, startFrame: number): boolean {
    return armPreparedAudioRecordingStartRepo(trackId, startFrame);
}
