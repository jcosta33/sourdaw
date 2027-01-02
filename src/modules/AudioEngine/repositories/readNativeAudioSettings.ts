import { logger } from '#/infra/logger/appLogger';

import {
    defaultNativeAudioSettings,
    normalizeNativeAudioSettings,
    type NativeAudioSettings,
} from '../models/NativeAudioDeviceSettings';

const NATIVE_AUDIO_SETTINGS_STORAGE_KEY = 'sourdaw-native-audio-settings';

/** Read client-local native audio hardware settings from localStorage, falling back to defaults when missing or corrupt. */
export function readNativeAudioSettings(): NativeAudioSettings {
    if (typeof localStorage === 'undefined') {
        return defaultNativeAudioSettings;
    }

    try {
        const raw = localStorage.getItem(NATIVE_AUDIO_SETTINGS_STORAGE_KEY);
        if (raw === null) {
            return defaultNativeAudioSettings;
        }
        const parsed: unknown = JSON.parse(raw);
        return normalizeNativeAudioSettings(parsed);
    } catch (error) {
        logger.warn(`Failed to read native audio settings from localStorage: ${String(error)}`);
        return defaultNativeAudioSettings;
    }
}
