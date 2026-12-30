import { describe, expect, it } from 'vitest';

import { fitPianoRollToolbar } from '../fitPianoRollToolbar';

const row = (rowWidth: number, over: Partial<Parameters<typeof fitPianoRollToolbar>[0]> = {}) =>
    fitPianoRollToolbar({ rowWidth, showsChordType: false, constrainOn: false, ...over });

describe('fitPianoRollToolbar', () => {
    it('moves the sliders first, then Constrain, then Fold', () => {
        expect(row(892)).toEqual({ slidersInOptions: false, constrainInOptions: false, foldInOptions: false });
        expect(row(891)).toEqual({ slidersInOptions: true, constrainInOptions: false, foldInOptions: false });
        expect(row(737)).toEqual({ slidersInOptions: true, constrainInOptions: true, foldInOptions: false });
        expect(row(649)).toEqual({ slidersInOptions: true, constrainInOptions: true, foldInOptions: true });
    });

    it('makes room for the chord type the Chord key shows', () => {
        expect(row(900, { showsChordType: true }).slidersInOptions).toBe(true);
        expect(row(944, { showsChordType: true }).slidersInOptions).toBe(false);
    });

    it('counts the width of a Constrain key that stays because it is on', () => {
        expect(row(700).foldInOptions).toBe(false);
        expect(row(700, { constrainOn: true }).foldInOptions).toBe(true);
    });
});
