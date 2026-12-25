import { type FermenterPatch } from '../models/FermenterPatch';

import { mapFermenterPatchToDspPatch } from './fermenterParamBridge/mapFermenterPatchToDspPatch';

/**
 * What the engine is sent of a patch. The layer being edited is left out: the engine only routes later writes by
 * it, so it changes no sound.
 */
function heardValues(patch: FermenterPatch): Record<string, number> {
    return mapFermenterPatchToDspPatch({ patch: { ...patch, activeLayer: undefined } });
}

/** Whether two patches sound the same, whatever their names. */
export function fermenterPatchesSoundAlike(left: FermenterPatch, right: FermenterPatch): boolean {
    const heard = heardValues(left);
    const other = heardValues(right);
    const keys = Object.keys({ ...heard, ...other });
    return keys.every((key) => heard[key] === other[key]);
}
