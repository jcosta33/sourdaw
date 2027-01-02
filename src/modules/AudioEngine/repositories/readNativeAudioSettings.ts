import { createPlainJsonLocalStorage } from '#/infra/store/storage/createPlainJsonLocalStorage';

import {
    defaultNativeAudioSettings,
    normalizeNativeAudioSettings,
    type NativeAudioSettings,
} from '../models/NativeAudioDeviceSettings';

/** Read client-local native audio hardware settings from localStorage, falling back to defaults when missing or corrupt. */
export function readNativeAudioSettings(): NativeAudioSettings {
    const storage = createPlainJsonLocalStorage<NativeAudioSettings>({
        key: 'sourdaw-native-audio-settings',
        decode: normalizeNativeAudioSettings,
    });
    return storage.get() ?? defaultNativeAudioSettings;
}
