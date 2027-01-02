type NativeCrumbsParamWriteInput = {
    deviceId: string;
    paramId: string;
    value: number;
};

type NativeCrumbsParamWriter = (input: NativeCrumbsParamWriteInput) => void;

let registeredWriter: NativeCrumbsParamWriter | null = null;

/**
 * Port forwarding Crumbs parameter writes from AudioEngine into the Crumbs
 * native bridge without AudioEngine importing the Crumbs module directly.
 */
export const nativeCrumbsParamWriter = {
    configure(writer: NativeCrumbsParamWriter): void {
        if (registeredWriter === null) {
            registeredWriter = writer;
            return;
        }
        if (registeredWriter !== writer) {
            throw new Error('nativeCrumbsParamWriter.configure: the registered writer differs from the existing one');
        }
    },
    write(input: NativeCrumbsParamWriteInput): void {
        if (registeredWriter === null) {
            throw new Error(
                'nativeCrumbsParamWriter: writer is not registered; call registerDeviceEnginePorts() from #/app/registerDeviceEnginePorts'
            );
        }
        registeredWriter(input);
    },
};
