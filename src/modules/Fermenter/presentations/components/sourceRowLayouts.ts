/**
 * How the Oscillator tab's row stands at each width of the inspector. The group in the middle is Unison, or
 * the engine's own. Source and it share the width that Noise, the grooves and a list or key group leave, by
 * their number of knobs. No knob column goes under 48px: below that width the middle group and Noise take a
 * second line, and lower still each group has its own.
 */
export type SourceRowLayout = {
    grid: string;
    source: string;
    afterSource: string;
    middle: string;
    afterMiddle: string;
};

// Where all three stand on one line, Source and the groove after it take one track each.
const PAIR_LINES = {
    24: {
        source: '@min-[24rem]/inspector:col-span-3',
        afterSource: '@min-[24rem]/inspector:col-span-3',
        afterMiddle: '@min-[24rem]/inspector:daw-groove-y @min-[24rem]/inspector:h-auto',
    },
    25: {
        source: '@min-[25rem]/inspector:col-span-3',
        afterSource: '@min-[25rem]/inspector:col-span-3',
        afterMiddle: '@min-[25rem]/inspector:daw-groove-y @min-[25rem]/inspector:h-auto',
    },
    29: {
        source: '@min-[29rem]/inspector:col-span-3',
        afterSource: '@min-[29rem]/inspector:col-span-3',
        afterMiddle: '@min-[29rem]/inspector:daw-groove-y @min-[29rem]/inspector:h-auto',
    },
    31: {
        source: '@min-[31rem]/inspector:col-span-3',
        afterSource: '@min-[31rem]/inspector:col-span-3',
        afterMiddle: '@min-[31rem]/inspector:daw-groove-y @min-[31rem]/inspector:h-auto',
    },
};

// Wavetable and Analog: Source 4, Unison 3.
export const UNISON_LAYOUT: SourceRowLayout = {
    grid: '@min-[24rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[40rem]/inspector:grid-cols-[minmax(0,4fr)_2px_minmax(0,3fr)_2px_158px]',
    source: `${PAIR_LINES[24].source} @min-[40rem]/inspector:col-span-1`,
    afterSource: `${PAIR_LINES[24].afterSource} @min-[40rem]/inspector:col-span-1 @min-[40rem]/inspector:daw-groove-y @min-[40rem]/inspector:h-auto`,
    middle: '',
    afterMiddle: PAIR_LINES[24].afterMiddle,
};

const FM_LAYOUT: SourceRowLayout = {
    // The engine's group takes two tracks: its knobs' share, and the algorithm list's own width.
    grid: '@min-[29rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[43rem]/inspector:grid-cols-[minmax(0,4fr)_2px_minmax(0,2fr)_144px_2px_158px]',
    source: `${PAIR_LINES[29].source} @min-[43rem]/inspector:col-span-1`,
    afterSource: `${PAIR_LINES[29].afterSource} @min-[43rem]/inspector:col-span-1 @min-[43rem]/inspector:daw-groove-y @min-[43rem]/inspector:h-auto`,
    middle: '@min-[43rem]/inspector:col-span-2',
    afterMiddle: PAIR_LINES[29].afterMiddle,
};

const STRING_LAYOUT: SourceRowLayout = {
    grid: '@min-[24rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[35rem]/inspector:grid-cols-[minmax(0,4fr)_2px_minmax(0,2fr)_2px_158px]',
    source: `${PAIR_LINES[24].source} @min-[35rem]/inspector:col-span-1`,
    afterSource: `${PAIR_LINES[24].afterSource} @min-[35rem]/inspector:col-span-1 @min-[35rem]/inspector:daw-groove-y @min-[35rem]/inspector:h-auto`,
    middle: '',
    afterMiddle: PAIR_LINES[24].afterMiddle,
};

const GRAINS_LAYOUT: SourceRowLayout = {
    grid: '@min-[31rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[45rem]/inspector:grid-cols-[minmax(0,4fr)_2px_minmax(0,6fr)_2px_158px]',
    source: `${PAIR_LINES[31].source} @min-[45rem]/inspector:col-span-1`,
    afterSource: `${PAIR_LINES[31].afterSource} @min-[45rem]/inspector:col-span-1 @min-[45rem]/inspector:daw-groove-y @min-[45rem]/inspector:h-auto`,
    middle: '',
    afterMiddle: PAIR_LINES[31].afterMiddle,
};

const PARTIALS_LAYOUT: SourceRowLayout = {
    grid: '@min-[25rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[40rem]/inspector:grid-cols-[minmax(0,4fr)_2px_minmax(0,4fr)_2px_158px]',
    source: `${PAIR_LINES[25].source} @min-[40rem]/inspector:col-span-1`,
    afterSource: `${PAIR_LINES[25].afterSource} @min-[40rem]/inspector:col-span-1 @min-[40rem]/inspector:daw-groove-y @min-[40rem]/inspector:h-auto`,
    middle: '',
    afterMiddle: PAIR_LINES[25].afterMiddle,
};

const SAMPLE_LAYOUT: SourceRowLayout = {
    // The engine's group takes two tracks: its knobs' share, and the play mode keys' own width.
    grid: '@min-[25rem]/inspector:grid-cols-[minmax(0,1fr)_2px_158px] @min-[40rem]/inspector:grid-cols-[minmax(0,4fr)_2px_minmax(0,2fr)_86px_2px_158px]',
    source: `${PAIR_LINES[25].source} @min-[40rem]/inspector:col-span-1`,
    afterSource: `${PAIR_LINES[25].afterSource} @min-[40rem]/inspector:col-span-1 @min-[40rem]/inspector:daw-groove-y @min-[40rem]/inspector:h-auto`,
    middle: '@min-[40rem]/inspector:col-span-2',
    afterMiddle: PAIR_LINES[25].afterMiddle,
};

/** By engine, for the engines with their own group. */
export const ENGINE_LAYOUTS: Partial<Record<number, SourceRowLayout>> = {
    2: FM_LAYOUT,
    3: STRING_LAYOUT,
    4: GRAINS_LAYOUT,
    5: PARTIALS_LAYOUT,
    6: SAMPLE_LAYOUT,
};
