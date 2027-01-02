import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type NativeReconfigureBufferResult } from '../../models/NativeAudioDeviceSettings';
import { parseReconfigureBufferResponse } from '../../models/parseNativeAudioDevicePayloads';

/** Set the native engine's preferred output buffer size in frames. */
export async function setNativePreferredBufferFrames(
    requestedBufferFrames: number | null
): Promise<NativeReconfigureBufferResult> {
    if (!isDesktopRuntime()) {
        return { outcome: 'unchanged', requestedBufferFrames, retiredInstanceIds: [] };
    }

    return parseReconfigureBufferResponse(
        await desktopInvoke('set_preferred_buffer_frames', { requestedBufferFrames })
    );
}
