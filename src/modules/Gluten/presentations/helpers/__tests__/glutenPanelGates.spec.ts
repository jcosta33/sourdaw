import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type GlutenPatch } from '../../../models/GlutenPatch';
import { GLUTEN_TOPOLOGY_OWNED_CONTROLS } from '../../../models/GlutenTopologyGating';
import { cardNotice, CHARACTER_CONTROL_LABELS, characterStagesFor, gateFor } from '../glutenPanelGates';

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

        expect(gateFor(patch, 'release', 'Let go').explanation).toMatch(/^Let go does not apply to the Diode/);
    });
});

describe('cardNotice', () => {
    it.each(['vca', 'opto', 'fet', 'diode'] as const)('stays silent for Threshold on %s', (topology) => {
        expect(cardNotice(patchWith({ topology }), [['threshold', 'Threshold']])).toBeNull();
    });

    it.each([
        ['vca', null],
        [
            'opto',
            'Knee and Release are inert here. Select VCA, or run VCA in Stage two, to use this. ' +
                'Select VCA or FET, or run one of them in Stage two, to use this.',
        ],
        ['fet', 'Knee is inert here. Select VCA, or run VCA in Stage two, to use this.'],
        [
            'diode',
            'Knee and Release are inert here. Select VCA, or run VCA in Stage two, to use this. ' +
                'Select VCA or FET, or run one of them in Stage two, to use this.',
        ],
    ] as const)('names what %s refuses and the way back', (topology, expected) => {
        expect(cardNotice(patchWith({ topology, blendAmount: 0 }), ENTRIES)).toBe(expected);
    });

    it('drops a control a running Stage two can hear', () => {
        const patch = patchWith({ topology: 'diode', blendTopology: 'fet', blendAmount: 0.5 });

        expect(cardNotice(patch, ENTRIES)).toBe(
            'Knee is inert here. Select VCA, or run VCA in Stage two, to use this.'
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

describe('CHARACTER_CONTROL_LABELS', () => {
    it('labels every control a topology owns', () => {
        const unlabelled = Object.values(GLUTEN_TOPOLOGY_OWNED_CONTROLS)
            .flat()
            .filter((paramKey) => CHARACTER_CONTROL_LABELS[paramKey] === undefined);

        expect(unlabelled).toEqual([]);
    });
});
