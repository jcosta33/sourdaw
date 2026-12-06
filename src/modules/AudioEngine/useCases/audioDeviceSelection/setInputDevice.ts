import { retireNativeInputMonitoring } from '../livePlayback/retireNativeInputMonitoring';

import { audioDeviceStore } from './helpers';

export function setInputDevice(deviceId: string): void {
    const current = audioDeviceStore.value;
    audioDeviceStore.set({
        selectedOutputId: current?.selectedOutputId ?? null,
        selectedInputId: deviceId,
    });
    if (current?.selectedInputId !== deviceId) {
        retireNativeInputMonitoring();
    }
}
