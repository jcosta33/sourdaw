import { parseAudioInputSelection, type AudioInputChannelMode } from '../../models/AudioInputSelection';

export type RecordingInputSpec = {
    inputKey: string;
    audioConstraints: MediaTrackConstraints;
    channelMode: AudioInputChannelMode;
};

export function resolveRecordingInputSpec(
    inputId?: string | null,
    options?: { trackStopPrefix?: true }
): RecordingInputSpec {
    const { deviceId, channelMode } = parseAudioInputSelection(inputId);
    const audioConstraints: MediaTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
    };
    if (deviceId) {
        audioConstraints.deviceId = { exact: deviceId };
    }
    const prefixSuffix = options?.trackStopPrefix ? ':prefix' : '';
    const inputKey = `${channelMode}:${deviceId ?? 'default'}${prefixSuffix}`;
    return { inputKey, audioConstraints, channelMode };
}
