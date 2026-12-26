type CompoundModulationRestore = {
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
            throw new Error('Compound modulation restore dependencies are not registered');
        }
        return dependencies;
    },
};
