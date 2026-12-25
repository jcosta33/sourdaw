import { engineSelector } from './FermenterEngineSelector';
import { FILTER_MODE_NAMES, FILTER_MODEL_NAMES } from './FermenterPatch';

/** The models of `filterModel` in the order the engine numbers them. */
export const FILTER_MODEL = { svf: 0, moog: 1, diode: 2, formant: 3, ms20: 4, sem: 5 } as const;

/**
 * SEM reads the type as a position from low pass through notch to high pass (`voice.rs`), so the second type is
 * not high pass and the fourth is not a notch.
 */
const SEM_MODE_NAMES = ['Low', 'Low notch', 'High notch', 'High'] as const;

/** The model the engine plays for a stored `filterModel`. */
export function filterModelOf(stored: number): number {
    return engineSelector(stored, FILTER_MODEL_NAMES.length - 1);
}

export function filterUsesType(filterModel: number): boolean {
    const model = filterModelOf(filterModel);
    return model === FILTER_MODEL.svf || model === FILTER_MODEL.sem;
}

/** The names of the four `filterMode` values as this model plays them. */
export function filterTypeNames(filterModel: number): readonly string[] {
    return filterModelOf(filterModel) === FILTER_MODEL.sem ? SEM_MODE_NAMES : FILTER_MODE_NAMES;
}
