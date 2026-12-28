type WriteParameter = (deviceId: string, paramId: string, value: number) => void;

let writer: WriteParameter | null = null;

export const glutenParameterPersistencePort = {
    configure(next: WriteParameter): void {
        writer = next;
    },
    write(deviceId: string, paramId: string, value: number): void {
        if (writer === null) {
            throw new Error(
                'glutenParameterPersistencePort.write: no parameter writer is registered; call registerDeviceEnginePorts() from #/app/registerDeviceEnginePorts'
            );
        }
        writer(deviceId, paramId, value);
    },
};
