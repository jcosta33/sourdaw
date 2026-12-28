import { type AppAction } from '#/utils/handlerContract';

type ScalarControl = {
    id: string;
    label: string;
    kind: 'choice' | 'knob';
    defaultValue: number;
    value: number;
    effectiveValue?: number;
    valuePresent: boolean;
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    format?: string;
    options?: readonly { value: number; label: string }[];
};

type YeastRack = {
    deviceId: string;
    processorTypes: readonly {
        type: Extract<AppAction, { type: 'addYeastProcessor' }>['payload']['type'];
        name: string;
    }[];
    processors: readonly {
        id: string;
        type: string;
        name: string;
        bypassed: boolean;
        parameters: readonly ScalarControl[];
    }[];
};

type ReadYeastRack = (deviceId: string) => YeastRack | null;
let readRack: ReadYeastRack | null = null;

export const yeastScalarReadPort = {
    configure(read: ReadYeastRack): void {
        readRack = read;
    },
    read(deviceId: string): YeastRack | null {
        if (readRack === null) {
            throw new Error(
                'yeastScalarReadPort: call registerSupportingServicePorts() from #/app/registerSupportingServicePorts before reading'
            );
        }
        return readRack(deviceId);
    },
};
