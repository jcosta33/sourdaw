import { enqueueNativeAudioSettingsOperation } from './enqueueNativeAudioSettingsOperation';
import { loadNativeAudioDeviceState } from './loadNativeAudioDeviceState';

/** Query native audio devices, device status, buffer status, and saved settings into `nativeAudioSettingsStore`. */
export function refreshNativeAudioDeviceState(): Promise<void> {
    return enqueueNativeAudioSettingsOperation(loadNativeAudioDeviceState);
}
