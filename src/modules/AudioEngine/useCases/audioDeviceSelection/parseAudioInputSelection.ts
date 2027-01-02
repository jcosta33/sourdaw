import { parseAudioInputSelection as parseSelection } from '../../models/AudioInputSelection';

export function parseAudioInputSelection(inputId: string | null | undefined): {
    readonly deviceId: string | null;
    readonly channelMode: 'stereo' | 'mono-1' | 'mono-2';
} {
    return parseSelection(inputId);
}
