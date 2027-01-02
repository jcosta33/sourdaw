import {
    type NativeReconfigureDeviceOutcome,
    type NativeRequestedAudioDevice,
} from '../../models/NativeAudioDeviceSettings';
import { setNativePreferredOutputDevice } from '../../repositories/engineLifecycle/setNativePreferredOutputDevice';

import {
    type NativeSettingUpdateOutcome,
    reconfigureNativeAudioSetting,
} from './reconfigureNativeAudioSetting';

/** Set and persist the native engine's preferred audio output device. */
export async function setNativeOutputDevice(
    device: NativeRequestedAudioDevice | null
): Promise<NativeSettingUpdateOutcome<NativeReconfigureDeviceOutcome>> {
    return reconfigureNativeAudioSetting({
        applyCommand: () => setNativePreferredOutputDevice(device),
        mergeSavedSettings: (previous) => ({ ...previous, outputDevice: device }),
    });
}
