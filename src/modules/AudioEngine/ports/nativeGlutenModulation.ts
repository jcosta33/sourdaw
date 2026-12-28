type NativeGlutenModulation = {
    isOwned: (trackId: string, deviceId: string, paramId: string) => boolean;
    request: (trackId: string, deviceId: string, paramId: string, isCurrent: () => boolean) => void;
    cancel: (trackId: string, deviceId: string, paramId: string) => void;
};

let collaborator: NativeGlutenModulation | null = null;

export const nativeGlutenModulation = {
    fill(value: NativeGlutenModulation): void {
        collaborator = value;
    },
    read(caller: string): NativeGlutenModulation {
        if (!collaborator) {
            throw new Error(
                `${caller}: native Gluten modulation is not registered; call registerCompoundModulationRestore()`
            );
        }
        return collaborator;
    },
};
