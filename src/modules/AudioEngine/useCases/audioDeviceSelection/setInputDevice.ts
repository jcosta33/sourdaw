import { retireNativeInputMonitoring } from '../livePlayback/retireNativeInputMonitoring';

import { audioDeviceStore } from './helpers';

export function setInputDevice(deviceId: string): void {
    const current = audioDeviceStore.value;
    audioDeviceStore.set({ ...current!, selectedInputId: deviceId });
    if (current?.selectedInputId !== deviceId) {
        retireNativeInputMonitoring(undefined, 'retarget');
    }
}
