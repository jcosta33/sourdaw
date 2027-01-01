import { describe, expect, it } from 'vitest';

import { ARTICULATION_ID_BY_TYPE, type ArticulationType } from '../../../models/LevainPatch';
import { articulationPartClassName } from '../levainPartColours';

const SHORT_STROKES: readonly ArticulationType[] = [
    'spiccato',
    'staccato',
    'staccatissimo',
    'col-legno',
    'marcato',
    'sforzando',
];
const PLUCKED: readonly ArticulationType[] = ['pizzicato', 'bartok-pizz'];

describe('articulationPartClassName', () => {
    it.each(SHORT_STROKES)('gives the short stroke %s Levain’s own colour', (type) => {
        expect(articulationPartClassName(type)).toBe('[--part-color:var(--color-device-levain)]');
    });

    it.each(PLUCKED)('gives the plucked %s amber', (type) => {
        expect(articulationPartClassName(type)).toBe('[--part-color:var(--color-part-amber)]');
    });

    it('gives every other articulation the colour of held notes', () => {
        const named = new Set<string>([...SHORT_STROKES, ...PLUCKED]);
        const held = (Object.keys(ARTICULATION_ID_BY_TYPE) as ArticulationType[]).filter((type) => !named.has(type));

        expect(held).toContain('sustain');
        expect(held).toContain('legato');
        for (const type of held) {
            expect(articulationPartClassName(type), type).toBe('[--part-color:var(--color-part-sage)]');
        }
    });
});
