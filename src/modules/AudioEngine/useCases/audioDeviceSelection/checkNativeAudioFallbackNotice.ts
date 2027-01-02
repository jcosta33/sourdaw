import { logger } from '#/infra/logger/appLogger';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { nativeAudioSettingsStore } from '../../stores/nativeAudioSettingsStore';

import { notifyNativeAudioFallback } from './notifyNativeAudioFallback';
import { refreshNativeAudioDeviceState } from './refreshNativeAudioDeviceState';

/**
 * Refresh native audio status after a lazy native engine boot and surface any
 * output-device fallback warning once per distinct fallback state.
 */
export async function checkNativeAudioFallbackNotice(): Promise<void> {
    if (!isDesktopRuntime()) {
        return;
    }

    try {
        await refreshNativeAudioDeviceState();
        notifyNativeAudioFallback(nativeAudioSettingsStore.value?.deviceStatus?.outputFallbackNotice ?? null);
    } catch (error) {
        logger.warn(`Failed to inspect native audio fallback notice: ${String(error)}`);
    }
}
