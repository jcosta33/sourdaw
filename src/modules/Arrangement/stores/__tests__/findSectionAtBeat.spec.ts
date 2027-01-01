import { describe, expect, it } from 'vitest';

import { findSectionAtBeat } from '../findSectionAtBeat';

const verse = { id: 'verse', name: 'Verse', startBeat: 4, endBeat: 12, color: '' };
const lift = { id: 'lift', name: 'Lift', startBeat: 8, endBeat: 10, color: '' };

describe('findSectionAtBeat', () => {
    it.each([
        { beat: 3.999, name: null },
        { beat: 4, name: 'Verse' },
        { beat: 11.999, name: 'Verse' },
        { beat: 12, name: null },
    ])('reads $name at beat $beat, with the start inside and the end outside', ({ beat, name }) => {
        expect(findSectionAtBeat([verse], beat)?.name ?? null).toBe(name);
    });

    it('takes the latest start where sections overlap, in either list order', () => {
        expect(findSectionAtBeat([verse, lift], 9)?.name).toBe('Lift');
        expect(findSectionAtBeat([lift, verse], 9)?.name).toBe('Lift');
        expect(findSectionAtBeat([lift, verse], 10)?.name).toBe('Verse');
    });
});
