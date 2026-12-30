/** The width each part of the piano roll's tool row takes, with the gap before it. */
const FIXED_WIDTH = 593;
const CHORD_TYPE_WIDTH = 52;
const FOLD_WIDTH = 57;
const CONSTRAIN_WIDTH = 88;
const SLIDERS_WIDTH = 154;

export type PianoRollToolbarFit = {
    slidersInOptions: boolean;
    constrainInOptions: boolean;
    foldInOptions: boolean;
};

type FitInput = {
    rowWidth: number;
    showsChordType: boolean;
    constrainOn: boolean;
};

/**
 * Which controls the Options list takes over at this row width: the sliders first, then Constrain, then Fold.
 * A key that is on also stays in the row, so it keeps its width there.
 */
export function fitPianoRollToolbar({ rowWidth, showsChordType, constrainOn }: FitInput): PianoRollToolbarFit {
    let needed = FIXED_WIDTH + FOLD_WIDTH + CONSTRAIN_WIDTH + SLIDERS_WIDTH;
    if (showsChordType) {
        needed += CHORD_TYPE_WIDTH;
    }

    const slidersInOptions = rowWidth < needed;
    if (slidersInOptions) {
        needed -= SLIDERS_WIDTH;
    }

    const constrainInOptions = rowWidth < needed;
    if (constrainInOptions && !constrainOn) {
        needed -= CONSTRAIN_WIDTH;
    }

    const foldInOptions = rowWidth < needed;

    return { slidersInOptions, constrainInOptions, foldInOptions };
}
