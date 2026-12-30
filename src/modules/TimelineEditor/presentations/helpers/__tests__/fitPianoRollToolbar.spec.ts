import { describe, expect, it } from 'vitest';

import { type PianoRollToolbarFit, fitPianoRollToolbar } from '../fitPianoRollToolbar';

const row = (rowWidth: number, over: Partial<Parameters<typeof fitPianoRollToolbar>[0]> = {}) =>
    fitPianoRollToolbar({ rowWidth, showsChordType: false, constrainOn: false, foldOn: false, ...over });

const listed = (fit: PianoRollToolbarFit): string[] => {
    const parts: [boolean, string][] = [
        [fit.slidersInOptions, 'sliders'],
        [fit.constrainInOptions, 'constrain'],
        [fit.foldInOptions, 'fold'],
        [fit.scaleInOptions, 'scale'],
        [fit.snapInOptions, 'snap'],
    ];
    return parts.filter(([inOptions]) => inOptions).map(([, name]) => name);
};

describe('fitPianoRollToolbar', () => {
    it.each([
        [809, []],
        [808, ['sliders']],
        [655, ['sliders']],
        [654, ['sliders', 'constrain']],
        [567, ['sliders', 'constrain']],
        [566, ['sliders', 'constrain', 'fold']],
        [510, ['sliders', 'constrain', 'fold']],
        [509, ['sliders', 'constrain', 'fold', 'scale']],
        [402, ['sliders', 'constrain', 'fold', 'scale']],
        [401, ['sliders', 'constrain', 'fold', 'scale', 'snap']],
    ])('lists in Options at %d px: %j', (width, parts) => {
        expect(listed(row(width))).toEqual(parts);
    });

    it('makes room for the chord type the Chord key shows', () => {
        expect(row(871, { showsChordType: true }).slidersInOptions).toBe(false);
        expect(row(870, { showsChordType: true }).slidersInOptions).toBe(true);
        expect(row(450, { showsChordType: true }).snapInOptions).toBe(true);
    });

    it('keeps a key that is on in the row, down to where it would push Options out', () => {
        const constrain = { constrainOn: true };
        expect(row(394, constrain)).toMatchObject({ constrainInOptions: true, constrainInRow: true });
        expect(row(393, constrain)).toMatchObject({ constrainInOptions: true, constrainInRow: false });

        const fold = { foldOn: true };
        expect(row(363, fold)).toMatchObject({ foldInOptions: true, foldInRow: true });
        expect(row(362, fold)).toMatchObject({ foldInOptions: true, foldInRow: false });
    });

    it('gives up Constrain before Fold when both are on', () => {
        const both = { constrainOn: true, foldOn: true };
        expect(row(451, both)).toMatchObject({ constrainInRow: true, foldInRow: true });
        expect(row(450, both)).toMatchObject({ constrainInRow: false, foldInRow: true });
        expect(row(362, both)).toMatchObject({ constrainInRow: false, foldInRow: false });
    });

    it('folds the tools into one key only below the row that holds all five', () => {
        expect(row(298).toolsFolded).toBe(false);
        expect(row(297).toolsFolded).toBe(true);
        expect(row(360, { showsChordType: true }).toolsFolded).toBe(false);
        expect(row(359, { showsChordType: true }).toolsFolded).toBe(true);
    });

    it('asks for the width of the Scale group that stands in the row', () => {
        expect(row(809).scaleGroupWidth).toBe(241);
        expect(row(510).scaleGroupWidth).toBe(96);
        expect(row(401).scaleGroupWidth).toBe(0);
    });
});
