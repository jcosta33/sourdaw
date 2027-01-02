import { type NativeReconfigureBufferOutcome } from '../../models/NativeAudioDeviceSettings';
import { setNativePreferredBufferFrames } from '../../repositories/engineLifecycle/setNativePreferredBufferFrames';

import {
    type NativeSettingUpdateOutcome,
    reconfigureNativeAudioSetting,
} from './reconfigureNativeAudioSetting';

/** Set and persist the native engine's preferred buffer size in frames. */
export async function setNativeBufferFrames(
    requestedBufferFrames: number | null
): Promise<NativeSettingUpdateOutcome<NativeReconfigureBufferOutcome>> {
    return reconfigureNativeAudioSetting({
        applyCommand: () => setNativePreferredBufferFrames(requestedBufferFrames),
        mergeSavedSettings: (previous) => ({ ...previous, bufferFrames: requestedBufferFrames }),
    });
}
