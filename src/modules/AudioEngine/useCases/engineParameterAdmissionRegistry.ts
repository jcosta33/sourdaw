type EngineParameterDevice = {
    type: string;
    parameterValues: Readonly<Record<string, number>>;
    deviceState?: unknown;
};

type EngineParameterAdmission = (device: EngineParameterDevice) => Readonly<Record<string, number>>;

type EngineParameterAdmissions = Readonly<Record<string, EngineParameterAdmission>>;

let registeredAdmissions: ReadonlyMap<string, EngineParameterAdmission> | null = null;

function findChangedDeviceType(
    current: ReadonlyMap<string, EngineParameterAdmission>,
    next: ReadonlyMap<string, EngineParameterAdmission>
): string | null {
    for (const deviceType of new Set([...current.keys(), ...next.keys()])) {
        if (current.get(deviceType) !== next.get(deviceType)) {
            return deviceType;
        }
    }
    return null;
}

function normalizeAdmissions(admissions: EngineParameterAdmissions): ReadonlyMap<string, EngineParameterAdmission> {
    const next = new Map<string, EngineParameterAdmission>();
    const configuredTypes = new Map<string, string>();
    for (const [deviceType, admission] of Object.entries(admissions)) {
        const normalizedType = deviceType.toLowerCase();
        const existingType = configuredTypes.get(normalizedType);
        if (existingType !== undefined) {
            throw new Error(
                `engineParameterAdmissionRegistry.configure: '${deviceType}' and '${existingType}' differ only by letter case and name the same device type '${normalizedType}'`
            );
        }
        configuredTypes.set(normalizedType, deviceType);
        next.set(normalizedType, admission);
    }
    return next;
}

/**
 * The complete engine parameter record for a device whose project truth may be
 * sparse. A device module whose panel has its own defaults for omitted values
 * fills this at boot, because AudioEngine may not import a device module.
 */
export const engineParameterAdmissionRegistry = {
    /**
     * Registering the identical admissions again is a no-op, so a caller that
     * cannot know whether registration already ran may repeat it. A different
     * set refuses.
     */
    configure(admissions: EngineParameterAdmissions): void {
        const next = normalizeAdmissions(admissions);
        if (registeredAdmissions === null) {
            registeredAdmissions = next;
            return;
        }
        const changedDeviceType = findChangedDeviceType(registeredAdmissions, next);
        if (changedDeviceType !== null) {
            throw new Error(
                `engineParameterAdmissionRegistry.configure: the admission for '${changedDeviceType}' differs from the registered one`
            );
        }
    },
    /**
     * The admitted parameter record for a device type, matched as the engine
     * matches its built-in bodies. A type with no admission keeps its own
     * parameter record, identity included.
     */
    resolve(device: EngineParameterDevice): Readonly<Record<string, number>> {
        const admission = registeredAdmissions?.get(device.type.toLowerCase());
        return admission ? admission(device) : device.parameterValues;
    },
};
