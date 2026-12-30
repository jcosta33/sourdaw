/**
 * The opaque colours a piano-roll note is drawn with, mixed once per clip colour and theme so that
 * no colour is computed per note.
 */
import { resolveToken } from '#/utils/UI/resolveToken';
import { type Rgba, clampRgba, mixOklab, parseCssColor } from '#/utils/UI/signalInk';

import { type PianoRollRowColors, resolveRowColors } from './gridRenderer';

export const DEFAULT_CLIP_COLOR = 'oklch(0.45 0.06 250)';

const LINE_SHARE_OF_CLIP = 0.62;
const OTHER_CLIP_EDGE_SHARE = 0.6;
const VELOCITY_STEPS = 128;
const CACHE_LIMIT = 256;
/** The relative luminance above which black reads better than white. */
const BLACK_INK_LUMINANCE = 0.179;
const EDGE_MIN_CONTRAST = 3;
const EDGE_INK_STEPS = 20;
const BAR_BODY_SHARE = 0.32;

export type NotePalette = {
    fills: readonly string[];
    selectedFills: readonly string[];
    labelInks: readonly string[];
    selectedLabelInks: readonly string[];
    edge: string;
    otherClipEdge: string;
    selectedEdge: string;
    ghost: string;
    /** A velocity lane bar, mixed with the lane's ground. */
    barBody: string;
    selectedBarBody: string;
    /** The bar's top edge: the line colour, readable on the lane. */
    barCap: string;
};

type PaletteTokens = {
    laneGround: string;
    noteInk: string;
    noteSelected: string;
    noteGround: string;
    edgeShare: string;
    ghostShare: string;
    rows: PianoRollRowColors;
};

const cache = new Map<string, NotePalette>();

const readPaletteTokens = (): PaletteTokens => ({
    laneGround: resolveToken('--color-piano-roll-lane', '#0a0908'),
    noteInk: resolveToken('--color-piano-roll-note-ink', '#fff0d6'),
    noteSelected: resolveToken('--color-piano-roll-note-selected', '#ffeed6'),
    noteGround: resolveToken('--color-piano-roll-note-ground', '#0b0908'),
    edgeShare: resolveToken('--piano-roll-note-edge-share', '80%'),
    ghostShare: resolveToken('--piano-roll-ghost-share', '42%'),
    rows: resolveRowColors(),
});

function parseOpaque(color: string, fallback: string): Rgba {
    const [red, green, blue] = parseCssColor(color) ?? parseCssColor(fallback) ?? [0, 0, 0, 1];
    return [red, green, blue, 1];
}

/** A percentage token as a fraction. */
export function parseShare(value: string, fallback: number): number {
    const percent = parseFloat(value);
    if (Number.isFinite(percent)) {
        return percent / 100;
    }
    return fallback;
}

function toCss(color: Rgba): string {
    const [red, green, blue] = clampRgba(color);
    return `rgb(${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)})`;
}

function relativeLuminance(color: Rgba): number {
    const [red, green, blue] = clampRgba(color);
    const linear = (channel: number): number => {
        if (channel <= 0.04045) {
            return channel / 12.92;
        }
        return ((channel + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function labelInkFor(fill: Rgba): string {
    return relativeLuminance(fill) > BLACK_INK_LUMINANCE ? '#000000' : '#ffffff';
}

/** Whether the colour, as drawn, holds the edge contrast against every row. */
function readsOnRows(color: Rgba, rows: readonly Rgba[]): boolean {
    const drawn = relativeLuminance(parseOpaque(toCss(color), '#000000'));
    return rows.every((row) => {
        const ground = relativeLuminance(row);
        const ratio = (Math.max(drawn, ground) + 0.05) / (Math.min(drawn, ground) + 0.05);
        return ratio >= EDGE_MIN_CONTRAST;
    });
}

/** The edge as mixed, or with as much note ink in it as it takes to read on the rows. */
function readableEdge(mixed: Rgba, ink: Rgba, rows: readonly Rgba[]): Rgba {
    let edge = mixed;
    for (let step = 1; step <= EDGE_INK_STEPS && !readsOnRows(edge, rows); step++) {
        edge = mixOklab(ink, step / EDGE_INK_STEPS, mixed);
    }
    return edge;
}

function velocityRamp(main: Rgba, ground: Rgba): { fills: string[]; labelInks: string[] } {
    const fills: string[] = [];
    const labelInks: string[] = [];
    for (let velocity = 0; velocity < VELOCITY_STEPS; velocity++) {
        const share = 0.14 + 0.86 * (velocity / (VELOCITY_STEPS - 1)) ** 1.2;
        const fill = mixOklab(main, share, ground);
        fills.push(toCss(fill));
        labelInks.push(labelInkFor(fill));
    }
    return { fills, labelInks };
}

function buildNotePalette(clipColor: string, tokens: PaletteTokens): NotePalette {
    const clip = parseOpaque(clipColor, DEFAULT_CLIP_COLOR);
    const ground = parseOpaque(tokens.noteGround, '#0b0908');
    const selected = parseOpaque(tokens.noteSelected, '#ffeed6');
    const ink = parseOpaque(tokens.noteInk, '#fff0d6');
    const line = mixOklab(clip, LINE_SHARE_OF_CLIP, ink);
    const rows = [parseOpaque(tokens.rows.plain, '#141210'), parseOpaque(tokens.rows.shaded, '#060505')];
    const edge = readableEdge(mixOklab(line, parseShare(tokens.edgeShare, 0.8), ground), ink, rows);

    const own = velocityRamp(line, ground);
    const chosen = velocityRamp(selected, ground);
    const lane = parseOpaque(tokens.laneGround, '#0a0908');

    return {
        fills: own.fills,
        labelInks: own.labelInks,
        selectedFills: chosen.fills,
        selectedLabelInks: chosen.labelInks,
        edge: toCss(edge),
        otherClipEdge: toCss(mixOklab(line, OTHER_CLIP_EDGE_SHARE, ground)),
        selectedEdge: toCss(selected),
        ghost: toCss(mixOklab(line, parseShare(tokens.ghostShare, 0.42), ground)),
        barBody: toCss(mixOklab(line, BAR_BODY_SHARE, lane)),
        selectedBarBody: toCss(mixOklab(selected, BAR_BODY_SHARE, lane)),
        barCap: toCss(readableEdge(line, ink, [lane])),
    };
}

/** A note's line colour as a CSS value, for DOM drawings that follow the theme by themselves. */
export function getNoteLineCss(clipColor: string): string {
    return `color-mix(in oklab, ${clipColor} ${LINE_SHARE_OF_CLIP * 100}%, var(--color-piano-roll-note-ink))`;
}

export function getNotePalette(clipColor: string): NotePalette {
    const tokens = readPaletteTokens();
    const key = [
        clipColor,
        tokens.noteInk,
        tokens.noteSelected,
        tokens.noteGround,
        tokens.edgeShare,
        tokens.ghostShare,
        tokens.rows.plain,
        tokens.rows.shaded,
        tokens.laneGround,
    ].join('|');

    const cached = cache.get(key);
    if (cached !== undefined) {
        return cached;
    }

    if (cache.size >= CACHE_LIMIT) {
        cache.clear();
    }
    const palette = buildNotePalette(clipColor, tokens);
    cache.set(key, palette);
    return palette;
}
