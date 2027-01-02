import { type NativeReconfigureSampleRateOutcome } from '../../models/NativeAudioDeviceSettings';
import { setNativePreferredSampleRate } from '../../repositories/engineLifecycle/setNativePreferredSampleRate';

import {
    type NativeSettingUpdateOutcome,
    reconfigureNativeAudioSetting,
} from './reconfigureNativeAudioSetting';

/** Set and persist the native engine's preferred sample rate in Hz. */
export async function setNativeSampleRate(
    requestedSampleRate: number | null
): Promise<NativeSettingUpdateOutcome<NativeReconfigureSampleRateOutcome>> {
    return reconfigureNativeAudioSetting({
        applyCommand: () => setNativePreferredSampleRate(requestedSampleRate),
        mergeSavedSettings: (previous) => ({ ...previous, sampleRate: requestedSampleRate }),
    });
}
