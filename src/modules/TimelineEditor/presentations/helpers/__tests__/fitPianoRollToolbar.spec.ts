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
    const groups = [parts.slotMin, tools, parts.options];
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
        [819, []],
        [818, ['sliders']],
        [665, ['sliders']],
        [664, ['sliders', 'constrain']],
        [577, ['sliders', 'constrain']],
        [576, ['sliders', 'constrain', 'fold']],
        [520, ['sliders', 'constrain', 'fold']],
        [519, ['sliders', 'constrain', 'fold', 'scale']],
        [412, ['sliders', 'constrain', 'fold', 'scale']],
        [411, ['sliders', 'constrain', 'fold', 'scale', 'snap']],
    ])('lists in Options at %d px: %j', (width, parts) => {
        expect(listed(row(width))).toEqual(parts);
    });

    it('makes room for the chord type the Chord key shows', () => {
        expect(row(879, { showsChordType: true }).slidersInOptions).toBe(false);
        expect(row(878, { showsChordType: true }).slidersInOptions).toBe(true);
        expect(row(450, { showsChordType: true }).snapInOptions).toBe(true);
    });

    it('keeps a key that is on in the row, down to where it would push Options out', () => {
        const constrain = { constrainOn: true };
        expect(row(404, constrain)).toMatchObject({ constrainInOptions: true, constrainInRow: true });
        expect(row(403, constrain)).toMatchObject({ constrainInOptions: true, constrainInRow: false });

        const fold = { foldOn: true };
        expect(row(373, fold)).toMatchObject({ foldInOptions: true, foldInRow: true });
        expect(row(372, fold)).toMatchObject({ foldInOptions: true, foldInRow: false });
    });

    it('gives up Constrain before Fold when both are on', () => {
        const both = { constrainOn: true, foldOn: true };
        expect(row(461, both)).toMatchObject({ constrainInRow: true, foldInRow: true });
        expect(row(460, both)).toMatchObject({ constrainInRow: false, foldInRow: true });
        expect(row(372, both)).toMatchObject({ constrainInRow: false, foldInRow: false });
    });

    it('folds the tools into one key only below the row that holds all five', () => {
        expect(row(308).toolsFolded).toBe(false);
        expect(row(307).toolsFolded).toBe(true);
        expect(row(368, { showsChordType: true }).toolsFolded).toBe(false);
        expect(row(367, { showsChordType: true }).toolsFolded).toBe(true);
    });

    it('puts keys that are on back once the folded tools leave them room', () => {
        expect(row(297, { foldOn: true })).toMatchObject({ toolsFolded: true, foldInRow: true });
        expect(row(359, { showsChordType: true, foldOn: true, constrainOn: true })).toMatchObject({
            toolsFolded: true,
            foldInRow: true,
            constrainInRow: false,
        });
        expect(row(305, { constrainOn: true })).toMatchObject({ toolsFolded: true, constrainInRow: true });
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
        expect(row(819).scaleGroupWidth).toBe(241);
        expect(row(520).scaleGroupWidth).toBe(96);
        expect(row(411).scaleGroupWidth).toBe(0);
    });
});
