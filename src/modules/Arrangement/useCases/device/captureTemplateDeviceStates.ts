import { type Device, type DeviceStateChunk } from '../../models/Track';
import { deviceTemplateStateAdapters } from '../../ports/deviceTemplateStateAdapters';

export function captureTemplateDeviceStates(devices: readonly Device[]) {
    const states: { deviceId: string; state: DeviceStateChunk | null }[] = [];
    for (const device of devices) {
        const adapter = deviceTemplateStateAdapters.read(device.type);
        if (!adapter) {
            continue;
        }
        if (devices.filter((candidate) => candidate.id === device.id).length !== 1) {
            return null;
        }
        states.push({ deviceId: device.id, state: adapter.capture(device.id) });
    }
    return states;
}
