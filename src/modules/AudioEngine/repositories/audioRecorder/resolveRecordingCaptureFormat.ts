import type { AudioInputChannelMode } from '../../models/AudioInputSelection';

function readReportedChannelCount(mediaStream: MediaStream): number | undefined {
    const stream: Partial<MediaStream> = mediaStream;
    if (typeof stream.getAudioTracks !== 'function') {
        return undefined;
    }
    const track: Partial<MediaStreamTrack> | undefined = stream.getAudioTracks().at(0);
    if (!track || typeof track.getSettings !== 'function') {
        return undefined;
    }
    return track.getSettings().channelCount;
}

export function resolveRecordingCaptureFormat(
    channelMode: AudioInputChannelMode,
    mediaStream: MediaStream
): { captureChannelCount: 1 | 2; nodeChannelCount: 1 | 2; inputChannel: 0 | 1 } {
    if (channelMode === 'mono-1') {
        return { captureChannelCount: 1, nodeChannelCount: 1, inputChannel: 0 };
    }
    if (channelMode === 'mono-2') {
        return { captureChannelCount: 1, nodeChannelCount: 2, inputChannel: 1 };
    }
    const channels = readReportedChannelCount(mediaStream) === 1 ? 1 : 2;
    return { captureChannelCount: channels, nodeChannelCount: channels, inputChannel: 0 };
}
