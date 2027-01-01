import { type LevainPatch } from '../models/LevainPatch';

import { getLevainProjectParameterId } from './getLevainProjectParameterId';
import { LEVAIN_MACRO_PARAM_IDS } from './levainMacros';
import { projectLevainPatchToEngineParameters } from './projectLevainPatchToEngineParameters';

/** The numeric fields reset by an instrument choice. Articulation lives in the identity chunk. */
export function projectLevainPresetParameters(patch: LevainPatch): Record<string, number> {
    return Object.fromEntries(
        projectLevainPatchToEngineParameters(patch)
            .filter(({ name }) => name !== 'current_articulation')
            .map(({ name, value }) => [getLevainProjectParameterId(name), value])
    );
}

/** The parameter updates for an instrument reset, deleting any saved performance knob positions. */
export function projectLevainInstrumentResetParameters(patch: LevainPatch): Record<string, number | null> {
    return {
        ...projectLevainPresetParameters(patch),
        ...Object.fromEntries(LEVAIN_MACRO_PARAM_IDS.map((id) => [id, null])),
    };
}
