import { logger } from '#/infra/logger/appLogger';

import { type NativeAudioSettings } from '../models/NativeAudioDeviceSettings';

const NATIVE_AUDIO_SETTINGS_STORAGE_KEY = 'sourdaw-native-audio-settings';

/** Persist client-local native audio hardware settings to localStorage without throwing on storage failures. */
export function writeNativeAudioSettings(settings: NativeAudioSettings): void {
    if (typeof localStorage === 'undefined') {
        return;
    }

    try {
        localStorage.setItem(NATIVE_AUDIO_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch (error) {
        logger.warn(`Failed to write native audio settings to localStorage: ${String(error)}`);
    }
}
