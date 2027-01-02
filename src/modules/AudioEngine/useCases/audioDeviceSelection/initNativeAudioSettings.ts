import { logger } from '#/infra/logger/appLogger';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultNativeAudioSettingsState,
    type NativeAudioSettings,
    type NativeOutputDeviceFallbackNotice,
} from '../../models/NativeAudioDeviceSettings';
import { isNativeAudioHostUnavailable } from '../../repositories/engineLifecycle/isNativeAudioHostUnavailable';
import { setNativePreferredBufferFrames } from '../../repositories/engineLifecycle/setNativePreferredBufferFrames';
import { setNativePreferredInputDevice } from '../../repositories/engineLifecycle/setNativePreferredInputDevice';
import { setNativePreferredOutputDevice } from '../../repositories/engineLifecycle/setNativePreferredOutputDevice';
import { setNativePreferredSampleRate } from '../../repositories/engineLifecycle/setNativePreferredSampleRate';
import { readNativeAudioSettings } from '../../repositories/readNativeAudioSettings';
import { nativeAudioSettingsStore } from '../../stores/nativeAudioSettingsStore';

import { refreshNativeAudioDeviceState } from './refreshNativeAudioDeviceState';

async function applySavedSettingsToNative(saved: NativeAudioSettings): Promise<boolean> {
    try {
        if (saved.outputDevice !== null) {
            await setNativePreferredOutputDevice(saved.outputDevice);
        }
        if (saved.inputDevice !== null) {
            await setNativePreferredInputDevice(saved.inputDevice);
        }
        if (saved.bufferFrames !== null) {
            await setNativePreferredBufferFrames(saved.bufferFrames);
        }
        if (saved.sampleRate !== null) {
            await setNativePreferredSampleRate(saved.sampleRate);
        }
        return true;
    } catch (error) {
        if (isNativeAudioHostUnavailable(error)) {
            return false;
        }
        logger.warn(`Failed to apply saved native audio settings on startup: ${String(error)}`);
        return true;
    }
}

function notifyOutputFallbackIfPresent(notice: NativeOutputDeviceFallbackNotice | null): void {
    if (notice === null) {
        return;
    }
    const requestedLabel = notice.requestedDeviceName ?? notice.requestedDeviceId;
    const grantedLabel = notice.grantedDeviceName ?? notice.grantedDeviceId ?? 'the system default device';
    const reasonText = notice.reason === 'device-missing' ? 'could not be found' : 'could not be opened';
    notifyUser(
        `Saved audio output "${requestedLabel}" ${reasonText}. Audio is playing on "${grantedLabel}".`,
        'warning'
    );
}

/**
 * Restore client-local native audio hardware preferences on desktop startup,
 * refresh device status, and warn the user if the saved output fell back.
 */
export async function initNativeAudioSettings(): Promise<void> {
    if (!isDesktopRuntime()) {
        return;
    }

    const saved = readNativeAudioSettings();
    const initial = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
    nativeAudioSettingsStore.set({ ...initial, savedSettings: saved });

    const hostAvailable = await applySavedSettingsToNative(saved);
    if (!hostAvailable) {
        return;
    }

    await refreshNativeAudioDeviceState();
    notifyOutputFallbackIfPresent(nativeAudioSettingsStore.value?.deviceStatus?.outputFallbackNotice ?? null);
}
