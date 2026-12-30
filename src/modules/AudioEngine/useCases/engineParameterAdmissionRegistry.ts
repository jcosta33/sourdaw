type EngineParameterDevice = {
    type: string;
    parameterValues: Readonly<Record<string, number>>;
    deviceState?: unknown;
};

type EngineParameterAdmission = (device: EngineParameterDevice) => Readonly<Record<string, number>>;

type AutomationAdmission = (device: EngineParameterDevice) => Readonly<Record<string, number>> | null;

type EngineParameterAdmissions = Readonly<Record<string, EngineParameterAdmission>>;

let automationAdmissions: ReadonlyMap<string, AutomationAdmission> = new Map();
type CachedAutomationValues = {
    values: EngineParameterDevice['parameterValues'];
    state: unknown;
    result: Readonly<Record<string, number>> | null;
};

const automationValues = new WeakMap<EngineParameterDevice, CachedAutomationValues>();

let registeredAdmissions: ReadonlyMap<string, EngineParameterAdmission> | null = null;

function findChangedDeviceType<AdmissionValue>(current: ReadonlyMap<string, AdmissionValue>, next: ReadonlyMap<string, AdmissionValue>): string | null {
    for (const deviceType of new Set([...current.keys(), ...next.keys()])) {
        if (current.get(deviceType) !== next.get(deviceType)) {
            return deviceType;
        }
    }
    return null;
}

function normalizeAdmissions<AdmissionValue>(admissions: Readonly<Record<string, AdmissionValue>>): ReadonlyMap<string, AdmissionValue> {
    const next = new Map<string, AdmissionValue>();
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
    configure(
        admissions: EngineParameterAdmissions,
        automation: Readonly<Record<string, AutomationAdmission>> = {}
    ): void {
        const next = normalizeAdmissions(admissions);
        const nextAutomation = normalizeAdmissions(automation);
        if (registeredAdmissions === null) {
            registeredAdmissions = next;
            automationAdmissions = nextAutomation;
            return;
        }
        const changedDeviceType =
            findChangedDeviceType(registeredAdmissions, next) ??
            findChangedDeviceType(automationAdmissions, nextAutomation);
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
    resolveAutomation(device: EngineParameterDevice): Readonly<Record<string, number>> | null {
        const admission = automationAdmissions.get(device.type.toLowerCase());
        if (!admission) {
            return device.parameterValues;
        }
        const cached = automationValues.get(device);
        if (cached && cached.values === device.parameterValues && cached.state === device.deviceState) {
            return cached.result;
        }
        const result = admission(device);
        automationValues.set(device, { values: device.parameterValues, state: device.deviceState, result });
        return result;
    },
    resolve(device: EngineParameterDevice): Readonly<Record<string, number>> {
        const admission = registeredAdmissions?.get(device.type.toLowerCase());
        return admission ? admission(device) : device.parameterValues;
    },
};
