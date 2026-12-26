import { type DeviceStateChunk } from '../../models/Track';

type TemplateStateAdapter = {
    capture: (deviceId: string) => DeviceStateChunk | null;
    prepareRestore: (deviceId: string, state: unknown) => () => void;
};

let adapters: Readonly<Record<string, TemplateStateAdapter>> = {};

export function setDeviceTemplateStateAdapters(value: Readonly<Record<string, TemplateStateAdapter>>): void {
    adapters = value;
}

export const deviceTemplateStateAdapters = {
    read(type: string): TemplateStateAdapter | undefined {
        if (!Object.hasOwn(adapters, type)) {
            return undefined;
        }
        return adapters[type];
    },
};
