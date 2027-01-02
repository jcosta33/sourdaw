import { formatAudioInputSelection as formatSelection } from '../../models/AudioInputSelection';

export function formatAudioInputSelection(
    deviceId: string | null,
    channelMode: 'stereo' | 'mono-1' | 'mono-2'
): string | null {
    return formatSelection(deviceId, channelMode);
}
