import {
    type NativeReconfigureDeviceOutcome,
    type NativeRequestedAudioDevice,
} from '../../models/NativeAudioDeviceSettings';
import { setNativePreferredInputDevice } from '../../repositories/engineLifecycle/setNativePreferredInputDevice';

import {
    type NativeSettingUpdateOutcome,
    reconfigureNativeAudioSetting,
} from './reconfigureNativeAudioSetting';

/** Set and persist the native engine's preferred audio input device. */
export async function setNativeInputDevice(
    device: NativeRequestedAudioDevice | null
): Promise<NativeSettingUpdateOutcome<NativeReconfigureDeviceOutcome>> {
    return reconfigureNativeAudioSetting({
        applyCommand: () => setNativePreferredInputDevice(device),
        mergeSavedSettings: (previous) => ({ ...previous, inputDevice: device }),
    });
}
