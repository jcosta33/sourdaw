import { logger } from '#/infra/logger/appLogger';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { defaultNativeAudioSettingsState } from '../../models/NativeAudioDeviceSettings';
import { getNativeAudioBufferStatus } from '../../repositories/engineLifecycle/getNativeAudioBufferStatus';
import { getNativeAudioDeviceStatus } from '../../repositories/engineLifecycle/getNativeAudioDeviceStatus';
import { isNativeAudioHostUnavailable } from '../../repositories/engineLifecycle/isNativeAudioHostUnavailable';
import { listNativeAudioDevices } from '../../repositories/engineLifecycle/listNativeAudioDevices';
import { readNativeAudioSettings } from '../../repositories/readNativeAudioSettings';
import { nativeAudioSettingsStore } from '../../stores/nativeAudioSettingsStore';

/** Query native audio devices, device status, buffer status, and saved settings into `nativeAudioSettingsStore`. */
export async function refreshNativeAudioDeviceState(): Promise<void> {
    if (!isDesktopRuntime()) {
        return;
    }

    const initial = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
    nativeAudioSettingsStore.set({ ...initial, loading: true });

    try {
        const [inventory, deviceStatus, bufferStatus] = await Promise.all([
            listNativeAudioDevices(),
            getNativeAudioDeviceStatus(),
            getNativeAudioBufferStatus(),
        ]);
        const savedSettings = readNativeAudioSettings();
        const latest = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
        nativeAudioSettingsStore.set({
            ...latest,
            inventory,
            deviceStatus,
            bufferStatus,
            savedSettings,
            loading: false,
        });
    } catch (error) {
        const latest = nativeAudioSettingsStore.value ?? defaultNativeAudioSettingsState;
        if (isNativeAudioHostUnavailable(error)) {
            nativeAudioSettingsStore.set({ ...latest, loading: false });
            return;
        }
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Failed to refresh native audio device state: ${message}`);
        nativeAudioSettingsStore.set({
            ...latest,
            loading: false,
            lastError: message,
        });
    }
}
