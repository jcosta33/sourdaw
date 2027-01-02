import { LEVAIN_MACRO_PARAM_IDS } from '../models/LevainMacros';
import { type LevainPatch } from '../models/LevainPatch';

import { projectLevainPresetParameters } from './projectLevainPresetParameters';

/** The parameter updates for an instrument reset, deleting any saved performance knob positions. */
export function projectLevainInstrumentResetParameters(patch: LevainPatch): Record<string, number | null> {
    return {
        ...projectLevainPresetParameters(patch),
        ...Object.fromEntries(LEVAIN_MACRO_PARAM_IDS.map((id) => [id, null])),
    };
}
