import { type CSSProperties } from 'react';

/** The pad colours of Toaster and Crumbs, one per pad. */
export const PAD_COLORS = [
    '#9d3c38',
    '#df8253',
    '#795b03',
    '#618253',
    '#75ad8d',
    '#0eb1c6',
    '#516b9a',
    '#ae90e9',
    '#d376a9',
    '#844e5b',
    '#88880a',
    '#0a8378',
    '#654fa1',
    '#c79875',
    '#286b81',
    '#b795c2',
] as const;

// Saved kits keep these values; each one is drawn as the colour at its index above.
const FORMER_PAD_COLORS: readonly string[] = [
    '#E06060',
    '#E08860',
    '#E0B060',
    '#B0E060',
    '#60E080',
    '#60C8E0',
    '#6088E0',
    '#8860E0',
    '#E060B0',
    '#E06080',
    '#C0C060',
    '#60E0C0',
    '#A080E0',
    '#E0A080',
    '#80C0E0',
    '#C080E0',
];

export function resolvePadColor(color: string): string {
    const formerIndex = FORMER_PAD_COLORS.indexOf(color.toUpperCase());
    return PAD_COLORS[formerIndex] ?? color;
}

type PadColorStyle = CSSProperties & { '--pad': string };

/** For an element with the `pad-tint` class, which derives the drawn colours from `--pad`. */
export function padColorStyle(color: string): PadColorStyle {
    return { '--pad': resolvePadColor(color) };
}
