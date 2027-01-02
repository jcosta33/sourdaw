import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type NativeAudioDeviceInventory } from '../../models/NativeAudioDeviceSettings';
import { parseAudioDeviceInventoryResponse } from '../../models/parseNativeAudioDevicePayloads';

/** Enumerate native host audio output and input devices. Returns empty lists off-desktop. */
export async function listNativeAudioDevices(): Promise<NativeAudioDeviceInventory> {
    if (!isDesktopRuntime()) {
        return { outputs: [], inputs: [] };
    }

    return parseAudioDeviceInventoryResponse(await desktopInvoke('list_audio_devices'));
}
