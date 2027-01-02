import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type NativeReconfigureSampleRateResult } from '../../models/NativeAudioDeviceSettings';
import { parseReconfigureSampleRateResponse } from '../../models/parseNativeAudioDevicePayloads';

/** Set the native engine's preferred sample rate in Hz (or null for device default). */
export async function setNativePreferredSampleRate(
    requestedSampleRate: number | null
): Promise<NativeReconfigureSampleRateResult> {
    if (!isDesktopRuntime()) {
        return { outcome: 'unchanged', requestedSampleRate, retiredInstanceIds: [] };
    }

    return parseReconfigureSampleRateResponse(
        await desktopInvoke('set_preferred_sample_rate', { requestedSampleRate })
    );
}
