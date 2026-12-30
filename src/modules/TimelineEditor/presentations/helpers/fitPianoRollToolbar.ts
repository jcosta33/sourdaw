/** The widths, in px, of the tool row's parts that their own elements are given. */
export const TOOL_ROW_PART_WIDTH = {
    slotMin: 44,
    chordKey: 88,
    snap: 92,
    scaleMin: 96,
    fold: 53,
    constrain: 84,
    options: 80,
    /** The one key the five tools fold into: its icon and a chevron. */
    toolKey: 49,
} as const;

const ROW_PADDING = 12;
const GROUP_GAP = 12;
const KEY_GAP = 4;
const TOOL_KEY_WIDTH = 26;
/** Five tool keys, 2px apart. */
const TOOLS_WIDTH = 138;
/** Two sliders of 48px, each behind a 14px icon and 4px, with 10px between them. */
const SLIDERS_WIDTH = 142;

export type PianoRollToolbarFit = {
    slidersInOptions: boolean;
    constrainInOptions: boolean;
    foldInOptions: boolean;
    scaleInOptions: boolean;
    snapInOptions: boolean;
    /** A key that is on can be listed in Options and still stand in the row. */
    constrainInRow: boolean;
    foldInRow: boolean;
    toolsFolded: boolean;
    /** The narrowest Scale, Fold and Constrain can stand together; 0 when none of them is in the row. */
    scaleGroupWidth: number;
};

type FitInput = {
    rowWidth: number;
    showsChordType: boolean;
    constrainOn: boolean;
    foldOn: boolean;
};

type RowParts = {
    fiveToolKeys: boolean;
    sliders: boolean;
    snap: boolean;
    scale: boolean;
    fold: boolean;
    constrain: boolean;
};

function scaleGroupWidth(inRow: RowParts): number {
    const { scaleMin, fold, constrain } = TOOL_ROW_PART_WIDTH;
    const widths: number[] = [];
    if (inRow.scale) {
        widths.push(scaleMin);
    }
    if (inRow.fold) {
        widths.push(fold);
    }
    if (inRow.constrain) {
        widths.push(constrain);
    }
    if (widths.length === 0) {
        return 0;
    }
    return widths.reduce((total, part) => total + part, KEY_GAP * (widths.length - 1));
}

function toolsWidth(inRow: RowParts, showsChordType: boolean): number {
    const { chordKey, toolKey } = TOOL_ROW_PART_WIDTH;
    if (!inRow.fiveToolKeys) {
        return toolKey;
    }
    if (showsChordType) {
        return TOOLS_WIDTH + chordKey - TOOL_KEY_WIDTH;
    }
    return TOOLS_WIDTH;
}

/** The narrowest row that holds these parts, with the clip slot at its smallest. */
function neededWidth(inRow: RowParts, showsChordType: boolean): number {
    const { slotMin, snap, options } = TOOL_ROW_PART_WIDTH;
    const tools = toolsWidth(inRow, showsChordType);
    let width = ROW_PADDING + slotMin + GROUP_GAP + tools + GROUP_GAP + options;
    if (inRow.snap) {
        width += GROUP_GAP + snap;
    }
    const groupWidth = scaleGroupWidth(inRow);
    if (groupWidth > 0) {
        width += GROUP_GAP + groupWidth;
    }
    if (inRow.sliders) {
        width += GROUP_GAP + SLIDERS_WIDTH;
    }
    return width;
}

/**
 * Which controls the Options list takes over at this row width, one step at a time: the sliders, Constrain,
 * Fold, Scale, then Snap. A key that is on stays in the row until it would push Options out of it. Last, the
 * five tool keys fold into one.
 */
export function fitPianoRollToolbar({ rowWidth, showsChordType, constrainOn, foldOn }: FitInput): PianoRollToolbarFit {
    const inRow: RowParts = {
        fiveToolKeys: true,
        sliders: true,
        snap: true,
        scale: true,
        fold: true,
        constrain: true,
    };
    const isShort = (): boolean => neededWidth(inRow, showsChordType) > rowWidth;

    const slidersInOptions = isShort();
    inRow.sliders = !slidersInOptions;
    const constrainInOptions = isShort();
    inRow.constrain = !constrainInOptions || constrainOn;
    const foldInOptions = isShort();
    inRow.fold = !foldInOptions || foldOn;
    const scaleInOptions = isShort();
    inRow.scale = !scaleInOptions;
    const snapInOptions = isShort();
    inRow.snap = !snapInOptions;

    if (isShort()) {
        inRow.constrain = false;
    }
    if (isShort()) {
        inRow.fold = false;
    }
    const toolsFolded = isShort();
    inRow.fiveToolKeys = !toolsFolded;

    return {
        toolsFolded,
        slidersInOptions,
        constrainInOptions,
        foldInOptions,
        scaleInOptions,
        snapInOptions,
        constrainInRow: inRow.constrain,
        foldInRow: inRow.fold,
        scaleGroupWidth: scaleGroupWidth(inRow),
    };
}
