import { prepareAudioRecording as prepareAudioRecordingRepo } from '../../repositories/audioRecorder/prepareAudioRecording';
import { getSelectedInputId } from '../audioDeviceSelection/getSelectedInputId';

export function prepareAudioRecording(
    trackId: string,
    inputId?: string | null,
    options?: { trackStopPrefix?: true }
): Promise<boolean> {
    const selectedInputId = inputId === undefined ? getSelectedInputId() : inputId;
    return prepareAudioRecordingRepo(trackId, selectedInputId, options);
}
