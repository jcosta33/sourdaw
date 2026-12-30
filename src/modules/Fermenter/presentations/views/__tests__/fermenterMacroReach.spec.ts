import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type FermenterMacroTarget, type FermenterPatch } from '../../../models/FermenterPatch';
import { fermenterMacroReach } from '../fermenterMacroReach';

function targetOf(overrides: Partial<FermenterMacroTarget>): FermenterMacroTarget {
    return { target: 'noiseLevel', center: 0.5, depth: 0.25, min: 0, max: 1, curve: 'linear', ...overrides };
}

/** A patch whose first macro has these targets. */
function patchWith(...targets: FermenterMacroTarget[]): FermenterPatch {
    return { ...DEFAULT_PATCH, macroMappings: [{ targets }] };
}

describe('fermenterMacroReach', () => {
    it.each([
        ['a linear target', targetOf({}), 0.25, 0.75],
        [
            'an exponential target',
            targetOf({ target: 'filterCutoff', center: 6000, depth: 4000, min: 20, max: 20_000, curve: 'exponential' }),
            2000,
            10_000,
        ],
        ['a negative depth', targetOf({ depth: -0.25 }), 0.75, 0.25],
        ['a target held by its own limits', targetOf({ depth: 0.5, min: 0.4, max: 0.6 }), 0.4, 0.6],
        ['a target held by the parameter range', targetOf({ center: 0.9, depth: 0.5, max: 5 }), 0.4, 1],
    ])('takes the ends of %s from the macro at 0 and at 1', (_, target, from, to) => {
        const reach = fermenterMacroReach(patchWith(target), 0).get(target.target);

        expect(reach?.from).toBeCloseTo(from, 9);
        expect(reach?.to).toBeCloseTo(to, 9);
    });

    it('gives the ends of the parameters the macro targets and of no other', () => {
        const reach = fermenterMacroReach(patchWith(targetOf({})), 0);

        expect([...reach.keys()]).toEqual(['noiseLevel']);
    });

    it('gives the same ends wherever the macro stands', () => {
        const patch = patchWith(targetOf({}));
        const turned: FermenterPatch = { ...patch, macros: [1, 0, 0, 0, 0, 0, 0, 0], noiseLevel: 0.75 };

        expect(fermenterMacroReach(turned, 0)).toEqual(fermenterMacroReach(patch, 0));
    });

    it('gives two equal ends to a target with no depth', () => {
        const reach = fermenterMacroReach(patchWith(targetOf({ depth: 0 })), 0).get('noiseLevel');

        expect(reach).toEqual({ from: 0.5, to: 0.5 });
    });

    it('takes what the mapping gives when two targets name one parameter', () => {
        const patch = patchWith(targetOf({}), targetOf({ center: 0.2, depth: 0.1 }));

        const reach = fermenterMacroReach(patch, 0).get('noiseLevel');

        expect(reach?.from).toBeCloseTo(0.1, 9);
        expect(reach?.to).toBeCloseTo(0.3, 9);
    });

    it('gives the default moves of a project saved without mappings', () => {
        const patch: FermenterPatch = { ...DEFAULT_PATCH, macroMappings: undefined };

        expect([...fermenterMacroReach(patch, 0)]).toEqual([['filterCutoff', { from: 180, to: 12_000 }]]);
    });

    it('gives nothing for a parameter the mapping does not know', () => {
        // A field of the patch that is not a parameter, so the mapping has no range for it.
        const unknown = targetOf({ target: 'name' });

        expect(fermenterMacroReach(patchWith(unknown), 0).size).toBe(0);
    });
});
