import { type KnobReach } from '#/components/daw/KnobReachArc';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { applyFermenterMacroMapping } from '../../useCases/applyFermenterMacroMapping';
import { normalizeMacroMappings } from '../components/macroTargets';

/**
 * For each parameter a macro targets, its value with that macro at 0 and at 1. A macro sets its targets and
 * does not add to them, so neither end depends on where the macro stands now.
 */
export function fermenterMacroReach(patch: FermenterPatch, macro: number): ReadonlyMap<string, KnobReach> {
    const atZero = applyFermenterMacroMapping({ patch, index: macro, value: 0 });
    const atFull = applyFermenterMacroMapping({ patch, index: macro, value: 1 });
    const targets = normalizeMacroMappings(patch.macroMappings)[macro]?.targets ?? [];
    const reach = new Map<string, KnobReach>();

    for (const { target } of targets) {
        const from = atZero[target];
        const to = atFull[target];
        if (typeof from === 'number' && typeof to === 'number') {
            reach.set(target, { from, to });
        }
    }

    return reach;
}
