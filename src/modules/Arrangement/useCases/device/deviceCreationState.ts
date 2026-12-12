import { type DeviceStateChunk } from '../../models/Track';

type DeviceStateFactories = Readonly<Record<string, () => DeviceStateChunk>>;
let factories: DeviceStateFactories = {};

export function setDeviceStateFactories(registered: DeviceStateFactories): void {
    factories = registered;
}

/** Used at creation. Project hydration and restore keep the recorded state. */
export const deviceCreationState = {
    create(deviceType: string): DeviceStateChunk | undefined {
        return Object.hasOwn(factories, deviceType) ? factories[deviceType]?.() : undefined;
    },
};
