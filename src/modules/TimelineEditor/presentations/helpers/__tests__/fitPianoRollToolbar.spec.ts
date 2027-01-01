import { describe, expect, it } from 'vitest';

import { type PianoRollToolbarFit, TOOL_ROW_PART_WIDTH, fitPianoRollToolbar } from '../fitPianoRollToolbar';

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

/** What the row's parts take, added up apart from the helper: gaps of 12, keys 4 apart, 6 padding a side. */
const takenWidth = (fit: PianoRollToolbarFit, showsChordType: boolean): number => {
    const parts = TOOL_ROW_PART_WIDTH;
    let tools = 5 * parts.toolKey + 4 * 2;
    if (showsChordType) {
        tools += parts.chordKey - parts.toolKey;
    }
    if (fit.toolsFolded) {
        tools = parts.toolMenuKey;
    }
    let options: number = parts.options;
    if (fit.optionsAsIcon) {
        options = parts.optionsIcon;
    }
    const groups = [parts.slotMin, tools, options];
    if (!fit.snapInOptions) {
        groups.push(parts.snap);
    }
    if (fit.scaleGroupWidth > 0) {
        groups.push(fit.scaleGroupWidth);
    }
    if (!fit.slidersInOptions) {
        groups.push(142);
    }
    return groups.reduce((total, part) => total + part, 12 + 12 * (groups.length - 1));
};

describe('fitPianoRollToolbar', () => {
    it.each([
        [875, []],
        [874, ['sliders']],
        [721, ['sliders']],
        [720, ['sliders', 'constrain']],
        [633, ['sliders', 'constrain']],
        [632, ['sliders', 'constrain', 'fold']],
        [576, ['sliders', 'constrain', 'fold']],
        [575, ['sliders', 'constrain', 'fold', 'scale']],
        [468, ['sliders', 'constrain', 'fold', 'scale']],
        [467, ['sliders', 'constrain', 'fold', 'scale', 'snap']],
    ])('lists in Options at %d px: %j', (width, parts) => {
        expect(listed(row(width))).toEqual(parts);
    });

    it('makes room for the chord type the Chord key shows', () => {
        expect(row(935, { showsChordType: true }).slidersInOptions).toBe(false);
        expect(row(934, { showsChordType: true }).slidersInOptions).toBe(true);
        expect(row(450, { showsChordType: true }).snapInOptions).toBe(true);
    });

    it.each([
        [781, ['sliders']],
        [780, ['sliders', 'constrain']],
        [693, ['sliders', 'constrain']],
        [692, ['sliders', 'constrain', 'fold']],
        [636, ['sliders', 'constrain', 'fold']],
        [635, ['sliders', 'constrain', 'fold', 'scale']],
        [528, ['sliders', 'constrain', 'fold', 'scale']],
        [527, ['sliders', 'constrain', 'fold', 'scale', 'snap']],
    ])('lists in Options at %d px with the chord type shown: %j', (width, parts) => {
        expect(listed(row(width, { showsChordType: true }))).toEqual(parts);
    });

    it('keeps a key that is on in the row while there is room for it', () => {
        const constrain = { constrainOn: true };
        expect(row(460, constrain)).toMatchObject({ constrainInOptions: true, constrainInRow: true });
        expect(row(459, constrain)).toMatchObject({ constrainInOptions: true, constrainInRow: false });

        const fold = { foldOn: true };
        expect(row(429, fold)).toMatchObject({ foldInOptions: true, foldInRow: true });
        expect(row(428, fold)).toMatchObject({ foldInOptions: true, foldInRow: false });
    });

    it('gives up Constrain before Fold when both are on', () => {
        const both = { constrainOn: true, foldOn: true };
        expect(row(517, both)).toMatchObject({ constrainInRow: true, foldInRow: true });
        expect(row(516, both)).toMatchObject({ constrainInRow: false, foldInRow: true });
        expect(row(428, both)).toMatchObject({ constrainInRow: false, foldInRow: false });
    });

    it('folds the tools into one key only below the row that holds all five', () => {
        expect(row(364).toolsFolded).toBe(false);
        expect(row(363).toolsFolded).toBe(true);
        expect(row(424, { showsChordType: true }).toolsFolded).toBe(false);
        expect(row(423, { showsChordType: true }).toolsFolded).toBe(true);
    });

    it('takes the word off Options only when the folded row is still too short, and keeps the slot its width', () => {
        expect(row(265).optionsAsIcon).toBe(false);
        expect(row(264).optionsAsIcon).toBe(true);
        expect(row(240, { foldOn: true, constrainOn: true })).toMatchObject({
            optionsAsIcon: true,
            foldInRow: false,
            constrainInRow: false,
        });
        expect(TOOL_ROW_PART_WIDTH.slotMin).toBe(100);
        expect(takenWidth(row(218), false)).toBe(213);
    });

    it('puts keys that are on back once the folded tools leave them room', () => {
        expect(row(353, { foldOn: true })).toMatchObject({ toolsFolded: true, foldInRow: true });
        expect(row(415, { showsChordType: true, foldOn: true, constrainOn: true })).toMatchObject({
            toolsFolded: true,
            foldInRow: true,
            constrainInRow: false,
        });
        expect(row(361, { constrainOn: true })).toMatchObject({ toolsFolded: true, constrainInRow: true });
    });

    it.each([
        { showsChordType: false, foldOn: false, constrainOn: false },
        { showsChordType: true, foldOn: false, constrainOn: false },
        { showsChordType: false, foldOn: true, constrainOn: true },
        { showsChordType: true, foldOn: true, constrainOn: true },
    ])('never asks for more than the row, from 1416 px down to 218 px: %j', (state) => {
        const tooWide: number[] = [];
        for (let width = 1416; width >= 218; width -= 1) {
            if (takenWidth(row(width, state), state.showsChordType) > width) {
                tooWide.push(width);
            }
        }

        expect(tooWide).toEqual([]);
    });

    it('lets the clip slot and the Scale slot grow only past the drawn row', () => {
        expect(row(942)).toMatchObject({ slotMaxWidth: 128, scaleMaxWidth: 96 });
        expect(row(962)).toMatchObject({ slotMaxWidth: 148, scaleMaxWidth: 116 });
        expect(row(1416)).toMatchObject({ slotMaxWidth: 180, scaleMaxWidth: 140 });
    });

    it('asks for the width of the Scale group that stands in the row', () => {
        expect(row(875).scaleGroupWidth).toBe(241);
        expect(row(576).scaleGroupWidth).toBe(96);
        expect(row(467).scaleGroupWidth).toBe(0);
    });
});
