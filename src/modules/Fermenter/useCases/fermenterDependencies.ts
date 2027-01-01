import type { GetAllTracksFn } from '#/utils/createFindDeviceRef';

// Dependency-injection contract for the Fermenter param bridge: the composition
// root supplies these so the module does not import the owning modules' barrels,
// which would close a value-graph cycle.
export type FermenterDependencies = {
    /**
     * The declared range, resolved on the key the descriptor actually declares.
     *
     * Injected rather than imported for the same cycle-breaking reason as the
     * write functions.
     *
     * It must be applied on this side of the DSP-key mapping. `updateDeviceParam`
     * clamps by looking the parameter up on the descriptor, but
     * `FERMENTER_DESCRIPTOR` declares camelCase ids while the engine receives the
     * snake_case DSP key. That key matches no descriptor entry, so clamping only
     * on the engine side would let every Fermenter parameter past its range.
     */
    clampDeviceParameterValue: (input: { deviceType: string; paramId: string; value: number }) => number;
    persistDevicePatch?: (deviceId: string, patch: Record<string, unknown>) => void;
    updateDeviceParam: (trackId: string, deviceId: string, paramId: string, value: number) => void;
    updateDevicePatch?: (trackId: string, deviceId: string, patch: Record<string, unknown>) => void;
    getAllTracks: GetAllTracksFn;
    resolveEligibleDeviceWriteTarget: (
        deviceId: string
    ) => { status: 'eligible'; trackId: string; deviceId: string } | { status: 'missing' | 'ineligible' };
};

export const fermenterDependenciesHolder: { current: FermenterDependencies | null } = {
    current: null,
};

export function setFermenterDependencies(deps: FermenterDependencies): void {
    fermenterDependenciesHolder.current = deps;
}
