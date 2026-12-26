import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type GlutenPatch } from '../../../models/GlutenPatch';
import { buildStylePatch } from '../glutenTypeAndStyle';

/** Every field a style may write is set to a value no style uses. */
const STARTING_PATCH: GlutenPatch = {
    ...DEFAULT_PATCH,
    name: 'Mine',
    topology: 'diode',
    threshold: -42,
    ratio: 2.5,
    attack: 33,
    release: 111,
    autoRelease: false,
    knee: 17,
    range: 44,
    mix: 0.3,
    makeup: 5,
};

describe('buildStylePatch', () => {
    it.each([
        [
            'glue',
            {
                topology: 'vca',
                threshold: -18,
                ratio: 4,
                attack: 10,
                release: 300,
                autoRelease: true,
                knee: 6,
                range: 15,
                mix: 1,
            },
        ],
        ['punch', { topology: 'fet', threshold: -20, ratio: 8, attack: 0.2, release: 250, autoRelease: false, mix: 1 }],
        ['smooth', { topology: 'opto', threshold: -25, ratio: 3, attack: 20, release: 500, autoRelease: true, mix: 1 }],
        [
            'pump',
            {
                topology: 'vca',
                threshold: -15,
                ratio: 4,
                attack: 0.5,
                release: 800,
                autoRelease: false,
                knee: 3,
                range: 20,
                mix: 1,
            },
        ],
    ] as const)('writes the %s fields and keeps every other one', (style, written) => {
        expect(buildStylePatch(style, STARTING_PATCH)).toEqual({ ...STARTING_PATCH, ...written, style });
    });
});
