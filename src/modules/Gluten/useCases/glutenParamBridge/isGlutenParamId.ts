import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { DEFAULT_PATCH, type GlutenPatch } from '../../models/GlutenPatch';

export type GlutenLinkedParamId = keyof typeof GLUTEN_PARAM_IDS & keyof GlutenPatch;

/** True only for ids that name both a Gluten parameter and a field on its patch. */
export function isGlutenParamId(paramId: string): paramId is GlutenLinkedParamId {
    return Object.hasOwn(GLUTEN_PARAM_IDS, paramId) && Object.hasOwn(DEFAULT_PATCH, paramId);
}
