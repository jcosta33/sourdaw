import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type GlutenPatch } from '../../../models/GlutenPatch';
import { characterStagesFor, gateFor } from '../glutenPanelGates';

function patchWith(overrides: Partial<GlutenPatch>): GlutenPatch {
    return { ...DEFAULT_PATCH, ...overrides };
}

const ENTRIES = [
    ['threshold', 'Threshold'],
    ['knee', 'Knee'],
    ['release', 'Release'],
] as const;

describe('gateFor', () => {
    it.each([
        ['vca', []],
        ['opto', ['knee', 'release']],
        ['fet', ['knee']],
        ['diode', ['knee', 'release']],
    ] as const)('refuses what %s cannot hear on its own', (topology, expected) => {
        const patch = patchWith({ topology, blendAmount: 0 });

        const refused = ENTRIES.filter(([paramKey, label]) => gateFor(patch, paramKey, label).isInert);

        expect(refused.map(([paramKey]) => paramKey)).toEqual(expected);
    });

    it('lets a running Stage two bring a control back, and not an idle one', () => {
        const running = patchWith({ topology: 'diode', blendTopology: 'vca', blendAmount: 0.5 });
        const idle = patchWith({ topology: 'diode', blendTopology: 'vca', blendAmount: 0 });

        expect(gateFor(running, 'release', 'Release').isInert).toBe(false);
        expect(gateFor(idle, 'release', 'Release').isInert).toBe(true);
    });

    it('names the control by the label it is given', () => {
        const patch = patchWith({ topology: 'diode' });

        expect(gateFor(patch, 'release', 'Let go').explanation).toMatch(
            /^Let go comes from Recovery on Diode, in five fixed steps\./
        );
    });
});

describe('characterStagesFor', () => {
    it('lists the primary topology once when Stage two names it too', () => {
        expect(characterStagesFor(patchWith({ topology: 'opto', blendTopology: 'opto' }))).toEqual(['opto']);
    });

    it('lists a different Stage-two topology after the primary, even while it is idle', () => {
        const patch = patchWith({ topology: 'fet', blendTopology: 'diode', blendAmount: 0 });

        expect(characterStagesFor(patch)).toEqual(['fet', 'diode']);
    });
});
