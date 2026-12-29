/**
 * Cross-module writers that the modulation engine needs to push computed
 * modulated values back to the audio engine each scheduler tick. Registered
 * once at app init with real implementations.
 *
 * They sit behind a DI seam because the modulation use case cannot import the
 * audio engine's use cases without forming a static module cycle.
 */
export type ModulationDependencies = {
    resolveAutomationValues?: (device: {
        type: string;
        parameterValues: Readonly<Record<string, number>>;
        deviceState?: unknown;
    }) => Readonly<Record<string, number>> | null;
    updateDeviceParam: (trackId: string, deviceId: string, paramId: string, value: number) => void;
    /**
     * The parameter's declared contract, or null when the device declares none
     * (Faust, hosted plugins, anything with discovered parameters). Carries
     * `automatable` as well as the range because modulation is one of the
     * routes that reaches a parameter without the lane picker ever being
     * involved, and the flag means nothing unless something enforces it.
     */
    getPluginParamRange: (
        deviceType: string,
        paramId: string
    ) => { min: number; max: number; defaultValue: number; automatable: boolean } | null;
    /**
     * `quantiseDeviceParameterValue`: the declared *type*, applied to the value
     * that leaves for the engine.
     *
     * Modulation is the last writer in a scheduler tick, so it decides what the
     * DSP ends up holding. `applyAutomation` runs first and delivers a rounded
     * index for a stepped parameter — and records that rounded index as the base
     * this pass reads — so a modulation write that skipped the same law simply
     * undid the rounding one line later: base 5 plus a 0.7 offset reached the
     * worklet as 5.7.
     */
    quantiseValue: (input: { deviceType: string; paramId: string; value: number }) => number;
};

let registeredDependencies: ModulationDependencies | null = null;

/** Stores the implementation; a later fill replaces an earlier one. */
export function setModulationDependencies(deps: ModulationDependencies): void {
    registeredDependencies = deps;
}

/**
 * The registered writers. Reading before registration throws rather than
 * skipping the modulation: a skipped write leaves every modulated parameter
 * unmodulated with no report.
 */
export const modulationDependenciesPort = {
    read(): ModulationDependencies {
        if (registeredDependencies === null) {
            throw new Error(
                'modulationDependenciesPort.read: modulation dependencies are not registered; call setModulationDependencies() from #/app/bootstrap (bootstrap does this)'
            );
        }
        return registeredDependencies;
    },
};

export function readAutomationValues(device: Parameters<NonNullable<ModulationDependencies['resolveAutomationValues']>>[0]) {
    const resolve = modulationDependenciesPort.read().resolveAutomationValues;
    return resolve ? resolve(device) : device.parameterValues;
}
