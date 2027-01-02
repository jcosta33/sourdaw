export type AudioInputChannelMode = 'stereo' | 'mono-1' | 'mono-2';

export type ParsedAudioInputSelection = {
    readonly deviceId: string | null;
    readonly channelMode: AudioInputChannelMode;
};

const MONO_1_PREFIX = 'sourdaw-input:v1:mono-1:';
const MONO_2_PREFIX = 'sourdaw-input:v1:mono-2:';

export function parseAudioInputSelection(inputId: string | null | undefined): ParsedAudioInputSelection {
    if (inputId === null || inputId === undefined || inputId === '') {
        return { deviceId: null, channelMode: 'stereo' };
    }
    if (inputId.startsWith(MONO_1_PREFIX)) {
        const rest = inputId.slice(MONO_1_PREFIX.length);
        return { deviceId: rest || null, channelMode: 'mono-1' };
    }
    if (inputId.startsWith(MONO_2_PREFIX)) {
        const rest = inputId.slice(MONO_2_PREFIX.length);
        return { deviceId: rest || null, channelMode: 'mono-2' };
    }
    return { deviceId: inputId, channelMode: 'stereo' };
}

export function formatAudioInputSelection(deviceId: string | null, channelMode: AudioInputChannelMode): string | null {
    if (channelMode === 'stereo') {
        return deviceId;
    }
    return `sourdaw-input:v1:${channelMode}:${deviceId ?? ''}`;
}
