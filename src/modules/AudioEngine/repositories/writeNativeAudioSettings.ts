import { createPlainJsonLocalStorage } from '#/infra/store/storage/createPlainJsonLocalStorage';

import { normalizeNativeAudioSettings, type NativeAudioSettings } from '../models/NativeAudioDeviceSettings';

/** Persist client-local native audio hardware settings to localStorage without throwing on storage failures. */
export function writeNativeAudioSettings(settings: NativeAudioSettings): void {
    const storage = createPlainJsonLocalStorage<NativeAudioSettings>({
        key: 'sourdaw-native-audio-settings',
        decode: normalizeNativeAudioSettings,
    });
    if (storage.trySet) {
        storage.trySet(settings);
        return;
    }
    storage.set(settings);
}
