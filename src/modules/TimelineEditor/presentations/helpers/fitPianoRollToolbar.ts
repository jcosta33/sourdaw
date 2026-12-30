/** The widths, in px, of the tool row's parts that their own elements are given. */
export const TOOL_ROW_PART_WIDTH = {
    /** What the row keeps for the clip slot, so that its name stays readable. */
    slotMin: 100,
    /** The slot's own minimum, the last floor in a row narrower than the parts need. */
    slotFloor: 44,
    slot: 128,
    slotMax: 180,
    toolKey: 28,
    chordKey: 88,
    /** The one key the five tools fold into: its icon and a chevron. */
    toolMenuKey: 49,
    snap: 92,
    scale: 96,
    scaleMax: 140,
    fold: 53,
    constrain: 84,
    options: 80,
    /** Options as an ellipsis alone. */
    optionsIcon: 28,
} as const;

/** The row the parts are drawn for. The clip slot and the Scale slot grow only in a row wider than this. */
const DRAWN_ROW_WIDTH = 942;

const ROW_PADDING = 12;
const GROUP_GAP = 12;
const KEY_GAP = 4;
/** Five tool keys, 2px apart. */
const TOOLS_WIDTH = 5 * TOOL_ROW_PART_WIDTH.toolKey + 4 * 2;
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
    optionsAsIcon: boolean;
    /** The narrowest Scale, Fold and Constrain can stand together; 0 when none of them is in the row. */
    scaleGroupWidth: number;
    slotMaxWidth: number;
    scaleMaxWidth: number;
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
    optionsWord: boolean;
};

function scaleGroupWidth(inRow: RowParts): number {
    const { scale, fold, constrain } = TOOL_ROW_PART_WIDTH;
    const widths: number[] = [];
    if (inRow.scale) {
        widths.push(scale);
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
    const { toolKey, chordKey, toolMenuKey } = TOOL_ROW_PART_WIDTH;
    if (!inRow.fiveToolKeys) {
        return toolMenuKey;
    }
    if (showsChordType) {
        return TOOLS_WIDTH + chordKey - toolKey;
    }
    return TOOLS_WIDTH;
}

/** The narrowest row that holds these parts and the width kept for the clip slot. */
function neededWidth(inRow: RowParts, showsChordType: boolean): number {
    const { slotMin, snap, options, optionsIcon } = TOOL_ROW_PART_WIDTH;
    const tools = toolsWidth(inRow, showsChordType);
    const optionsWidth = inRow.optionsWord ? options : optionsIcon;
    let width = ROW_PADDING + slotMin + GROUP_GAP + tools + GROUP_GAP + optionsWidth;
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
 * Fold, Scale, then Snap. A key that is on stays in the row while there is room for it. Then the five tool
 * keys fold into one, which makes room for keys that are on again. Last, Options loses its word.
 */
export function fitPianoRollToolbar({ rowWidth, showsChordType, constrainOn, foldOn }: FitInput): PianoRollToolbarFit {
    const inRow: RowParts = {
        fiveToolKeys: true,
        sliders: true,
        snap: true,
        scale: true,
        fold: true,
        constrain: true,
        optionsWord: true,
    };
    const isShort = (): boolean => neededWidth(inRow, showsChordType) > rowWidth;
    const dropOnKeysThatDoNotFit = (): void => {
        if (isShort()) {
            inRow.constrain = false;
        }
        if (isShort()) {
            inRow.fold = false;
        }
    };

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
    dropOnKeysThatDoNotFit();

    const toolsFolded = isShort();
    if (toolsFolded) {
        inRow.fiveToolKeys = false;
        inRow.fold = foldOn;
        inRow.constrain = constrainOn;
        dropOnKeysThatDoNotFit();
    }
    const optionsAsIcon = isShort();
    inRow.optionsWord = !optionsAsIcon;

    const { slot, slotMax, scale, scaleMax } = TOOL_ROW_PART_WIDTH;
    const beyondDrawn = Math.max(0, rowWidth - DRAWN_ROW_WIDTH);
    return {
        slidersInOptions,
        constrainInOptions,
        foldInOptions,
        scaleInOptions,
        snapInOptions,
        constrainInRow: inRow.constrain,
        foldInRow: inRow.fold,
        toolsFolded,
        optionsAsIcon,
        scaleGroupWidth: scaleGroupWidth(inRow),
        slotMaxWidth: Math.min(slotMax, slot + beyondDrawn),
        scaleMaxWidth: Math.min(scaleMax, scale + beyondDrawn),
    };
}
