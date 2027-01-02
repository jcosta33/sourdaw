import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import {
    type NativeReconfigureDeviceResult,
    type NativeRequestedAudioDevice,
} from '../../models/NativeAudioDeviceSettings';
import { parseReconfigureDeviceResponse } from '../../models/ParseNativeAudioDevicePayloads';

/** Set the native engine's preferred output device (or null for system default). */
export async function setNativePreferredOutputDevice(
    device: NativeRequestedAudioDevice | null
): Promise<NativeReconfigureDeviceResult> {
    if (!isDesktopRuntime()) {
        return { outcome: 'unchanged', retiredInstanceIds: [], clockDriftWarning: null };
    }

    return parseReconfigureDeviceResponse(
        await desktopInvoke('set_preferred_output_device', { device }),
        'set_preferred_output_device'
    );
}
