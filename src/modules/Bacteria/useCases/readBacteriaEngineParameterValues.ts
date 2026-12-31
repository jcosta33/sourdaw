import { getPluginById } from '#/modules/Arrangement/useCases';

import { type BacteriaBand } from '../models/BacteriaPatch';

type BacteriaProjectDevice = {
    parameterValues: Readonly<Record<string, number>>;
};

const BAND_PARAMETER = /^band\d+_(.+)$/;

/** The band values that are drawn or chosen, and the ones the panel shows at rest once they are gone. */
const REPLAYED_BAND_KEYS: ReadonlySet<string> = new Set([
    'solo',
    'mute',
    'gain',
    'convolutionIr',
    'driveCurveDrawn',
    'driveCurveX1',
    'driveCurveY1',
    'driveCurveX2',
    'driveCurveY2',
] satisfies (keyof BacteriaBand)[]);

/**
 * The numeric record an engine needs for a Bacteria device: what the project
 * stores, plus the resting value of each band's solo, mute, gain, body and drive
 * curve where it does not store one. An engine kept across a project change would
 * otherwise go on playing what the project no longer holds.
 */
export function readBacteriaEngineParameterValues(device: BacteriaProjectDevice): Readonly<Record<string, number>> {
    const stored = device.parameterValues;
    const absent: Record<string, number> = {};
    const absentDefaults = getPluginById('bacteria')?.undeclaredParameterDefaults ?? {};

    for (const [parameterId, value] of Object.entries(absentDefaults)) {
        const bandKey = BAND_PARAMETER.exec(parameterId)?.[1];
        if (bandKey === undefined || !REPLAYED_BAND_KEYS.has(bandKey)) {
            continue;
        }
        // A stored unprefixed value speaks for every band without its own, and
        // filling a band here would take its place.
        if (!Object.hasOwn(stored, parameterId) && !Object.hasOwn(stored, bandKey)) {
            absent[parameterId] = value;
        }
    }

    return { ...stored, ...absent };
}
