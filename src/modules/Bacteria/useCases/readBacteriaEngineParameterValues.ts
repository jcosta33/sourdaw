import { getPluginById } from '#/modules/Arrangement/useCases';

type BacteriaProjectDevice = {
    parameterValues: Readonly<Record<string, number>>;
};

const BAND_PREFIX = /^band\d+_/;

/**
 * The numeric record an engine needs for a Bacteria device: what the project
 * stores, plus the undrawn value of everything drawn or chosen that it does not
 * store. An engine kept across a project change would otherwise go on playing
 * what the project no longer holds.
 */
export function readBacteriaEngineParameterValues(device: BacteriaProjectDevice): Readonly<Record<string, number>> {
    const stored = device.parameterValues;
    const values = { ...stored };
    const undrawn = getPluginById('bacteria')?.undeclaredParameterDefaults ?? {};

    for (const [parameterId, value] of Object.entries(undrawn)) {
        // A stored unprefixed value speaks for every band without its own, and
        // filling a band here would take its place.
        const unprefixedId = parameterId.replace(BAND_PREFIX, '');
        if (!Object.hasOwn(stored, parameterId) && !Object.hasOwn(stored, unprefixedId)) {
            values[parameterId] = value;
        }
    }

    return values;
}
