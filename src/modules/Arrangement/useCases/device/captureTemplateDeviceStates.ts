import { type Device } from '../../models/Track';
import { deviceTemplateStateAdapters } from '../../ports/deviceTemplateStateAdapters';

export function captureTemplateDeviceStates(devices: readonly Device[]) {
    return devices.flatMap((device) => {
        const adapter = deviceTemplateStateAdapters.read(device.type);
        if (!adapter) {
            return [];
        }
        if (devices.filter((candidate) => candidate.id === device.id).length !== 1) {
            throw new Error('Ambiguous template device state association');
        }
        return [{ deviceId: device.id, state: adapter.capture(device.id) }];
    });
}
