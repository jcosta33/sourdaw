import { type DevicePreset, type SoundPreset } from '../../models/SoundPreset';
import { initialDeviceStates } from '../device/initialDeviceStates';

export function initialSidebarPresetDeviceState(preset: SoundPreset, device: DevicePreset) {
    if (preset.isFactory && preset.id === 'toaster-default' && device.type === 'toaster') {
        return initialDeviceStates.create(device.type);
    }
    return undefined;
}
