/**
 * The macro target list: which parameters can be targets, what a new target starts as, and every macro's
 * targets.
 */
import {
    DEFAULT_MACRO_MAPPINGS,
    FERMENTER_PARAMS,
    MACRO_LABELS,
    type FermenterMacroMapping,
    type FermenterMacroTarget,
    type FermenterPatch,
} from '../../models/FermenterPatch';

export const MAX_TARGETS_PER_MACRO = 3;

/** A macro's places for targets, which a row is known by. */
export const TARGET_SLOTS = ['first', 'second', 'third'] as const;

export const TARGET_PARAMS = FERMENTER_PARAMS.filter((param) => !param.step);

export function targetLabel(paramId: string): string {
    return FERMENTER_PARAMS.find((param) => param.id === paramId)?.label ?? paramId;
}

/** Every macro's targets; a project saved without mappings has the default moves. */
export function normalizeMacroMappings(
    mappings: readonly FermenterMacroMapping[] | undefined
): FermenterMacroMapping[] {
    return MACRO_LABELS.map((_, index) => ({
        targets: [...(mappings?.[index]?.targets ?? DEFAULT_MACRO_MAPPINGS[index]?.targets ?? [])],
    }));
}

export function createMacroTarget(paramId: string): FermenterMacroTarget {
    const param = TARGET_PARAMS.find((entry) => entry.id === paramId) ?? TARGET_PARAMS[0];
    const min = param?.min ?? 0;
    const max = param?.max ?? 1;
    const center = param?.default ?? min + (max - min) / 2;

    return {
        target: (param?.id ?? 'filterCutoff') as keyof FermenterPatch,
        center,
        depth: (max - min) / 2,
        min,
        max,
        curve: param?.scaling === 'log' ? 'exponential' : 'linear',
    };
}
