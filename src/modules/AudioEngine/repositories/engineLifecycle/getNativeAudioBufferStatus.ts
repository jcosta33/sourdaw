import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type NativeAudioBufferStatus } from '../../models/NativeAudioDeviceSettings';
import { parseAudioBufferStatusResponse } from '../../models/ParseNativeAudioDevicePayloads';

/** Read the native engine's requested vs granted buffer size and device-supported buffer bounds. */
export async function getNativeAudioBufferStatus(): Promise<NativeAudioBufferStatus | null> {
    if (!isDesktopRuntime()) {
        return null;
    }

    return parseAudioBufferStatusResponse(await desktopInvoke('get_audio_buffer_status'));
}
