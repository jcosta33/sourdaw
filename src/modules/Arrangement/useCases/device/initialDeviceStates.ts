import { type DeviceSnapshotState } from '../../models/DeviceSnapshot';

type InitialDeviceStateFactories = Readonly<Partial<Record<string, () => DeviceSnapshotState>>>;

let registeredFactories: InitialDeviceStateFactories | undefined;

/** Device-owned defaults are captured only by fresh insert compilers. */
export const initialDeviceStates = {
    configure(factories: InitialDeviceStateFactories): void {
        if (registeredFactories && registeredFactories !== factories) {
            throw new Error('initialDeviceStates.configure: device state factories already registered');
        }
        registeredFactories = factories;
    },
    create(deviceType: string): DeviceSnapshotState | undefined {
        if (registeredFactories && Object.hasOwn(registeredFactories, deviceType)) {
            return registeredFactories[deviceType]?.();
        }
        return undefined;
    },
};
