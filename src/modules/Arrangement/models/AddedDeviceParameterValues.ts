import {
    BACTERIA_LINEAR_CROSSOVER_REVISION_KEY,
    isCorrectedBacteriaLinearCrossoverRevision,
} from '#/utils/bacteriaParameterReplay';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { type PluginDescriptor } from './DeviceParameterTypes';

/**
 * The parameter values a placed device starts with: the internal values (the saved ones when given,
 * else the plugin's own), then every declared parameter at the value the plugin declares for it.
 */
export function composeAddedDeviceParameterValues(
    plugin: PluginDescriptor | undefined,
    initialInternalParameterValues?: Readonly<Record<string, number>>
): Record<string, number> {
    const internalValues = initialInternalParameterValues ?? plugin?.internalParameterValues ?? {};
    const declaredValues = Object.fromEntries(
        (plugin?.parameters ?? []).map((parameter) => [parameter.id, parameter.value])
    );
    return { ...internalValues, ...declaredValues };
}

/** Preserve absence on recorded Bacteria additions made before the revision existed. */
export function resolveAddedDeviceInternalParameters(
    plugin: PluginDescriptor | undefined,
    revision: unknown
): Readonly<Record<string, number>> | undefined {
    if (plugin?.id !== DEVICE_TYPE_IDS.bacteria) {
        return undefined;
    }
    const values = Object.fromEntries(
        Object.entries(plugin.internalParameterValues ?? {}).filter(
            ([key]) => key !== BACTERIA_LINEAR_CROSSOVER_REVISION_KEY
        )
    );
    if (isCorrectedBacteriaLinearCrossoverRevision(revision)) {
        values[BACTERIA_LINEAR_CROSSOVER_REVISION_KEY] = revision;
    }
    return values;
}
