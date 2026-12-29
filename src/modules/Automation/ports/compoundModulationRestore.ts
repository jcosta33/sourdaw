type LinkedDevice = Readonly<{ type: string; parameterValues: Record<string, number> }>;
type LinkedValues = Readonly<Record<string, Readonly<{ value: number | null }>>>;

type CompoundModulationRestore = {
    kept: (device: LinkedDevice, paramId: string) => LinkedValues | undefined;
    derive: (deviceType: string, paramId: string, value: number) => Readonly<Record<string, number>>;
    readAutomation: (trackId: string, deviceId: string, paramId: string) => number | undefined;
    write: (trackId: string, deviceId: string, values: readonly (readonly [string, number])[]) => void;
};

let dependencies: CompoundModulationRestore | undefined;

export const compoundModulationRestorePort = {
    configure(value: CompoundModulationRestore): void {
        dependencies = value;
    },
    read(): CompoundModulationRestore {
        if (!dependencies) {
            throw new Error(
                'compoundModulationRestorePort.read: dependencies are not registered; call registerCompoundModulationRestore() from #/app/registerCompoundModulationRestore'
            );
        }
        return dependencies;
    },
};
