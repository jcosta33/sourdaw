import { type Device } from '#/modules/Arrangement/stores';

type AutomationDeviceBaseValueReader = (
    device: Pick<Device, 'type' | 'parameterValues' | 'deviceState'>,
    paramId: string
) => number | undefined;

let registeredReader: AutomationDeviceBaseValueReader | null = null;

export const automationDeviceBaseValuePort = {
    configure(reader: AutomationDeviceBaseValueReader): void {
        registeredReader = reader;
    },
    read(): AutomationDeviceBaseValueReader {
        if (registeredReader === null) {
            throw new Error(
                'automationDeviceBaseValuePort.read: the device base value reader is not registered; call registerDeviceEnginePorts() from #/app/registerDeviceEnginePorts'
            );
        }
        return registeredReader;
    },
};
