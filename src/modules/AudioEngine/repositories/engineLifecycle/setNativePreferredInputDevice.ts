import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import {
    type NativeReconfigureDeviceResult,
    type NativeRequestedAudioDevice,
} from '../../models/NativeAudioDeviceSettings';
import { parseReconfigureDeviceResponse } from '../../models/parseNativeAudioDevicePayloads';

/** Set the native engine's preferred input device (or null for system default). */
export async function setNativePreferredInputDevice(
    device: NativeRequestedAudioDevice | null
): Promise<NativeReconfigureDeviceResult> {
    if (!isDesktopRuntime()) {
        return { outcome: 'unchanged', retiredInstanceIds: [], clockDriftWarning: null };
    }

    return parseReconfigureDeviceResponse(
        await desktopInvoke('set_preferred_input_device', { device }),
        'set_preferred_input_device'
    );
}
