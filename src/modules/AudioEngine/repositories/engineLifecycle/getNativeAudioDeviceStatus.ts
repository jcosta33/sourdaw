import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type NativeAudioDeviceStatus } from '../../models/NativeAudioDeviceSettings';
import { parseAudioDeviceStatusResponse } from '../../models/ParseNativeAudioDevicePayloads';

/** Read the native engine's requested vs granted audio device, fallback notice, clock warning, and sample rate. */
export async function getNativeAudioDeviceStatus(): Promise<NativeAudioDeviceStatus | null> {
    if (!isDesktopRuntime()) {
        return null;
    }

    return parseAudioDeviceStatusResponse(await desktopInvoke('get_audio_device_status'));
}
