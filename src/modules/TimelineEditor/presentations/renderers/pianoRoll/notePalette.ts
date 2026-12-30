/**
 * The opaque colours a piano-roll note is drawn with, mixed once per clip colour and theme so that
 * no colour is computed per note.
 */
import { resolveToken } from '#/utils/UI/resolveToken';
import { type Rgba, clampRgba, mixOklab, parseCssColor } from '#/utils/UI/signalInk';

export const DEFAULT_CLIP_COLOR = 'oklch(0.45 0.06 250)';

const LINE_SHARE_OF_CLIP = 0.62;
const OTHER_CLIP_EDGE_SHARE = 0.6;
const VELOCITY_STEPS = 128;
const CACHE_LIMIT = 256;
/** The relative luminance above which black reads better than white. */
const BLACK_INK_LUMINANCE = 0.179;

export type NotePalette = {
    fills: readonly string[];
    selectedFills: readonly string[];
    labelInks: readonly string[];
    selectedLabelInks: readonly string[];
    edge: string;
    otherClipEdge: string;
    selectedEdge: string;
    ghost: string;
};

type PaletteTokens = {
    noteInk: string;
    noteSelected: string;
    noteGround: string;
    edgeShare: string;
    ghostShare: string;
};

const cache = new Map<string, NotePalette>();

const readPaletteTokens = (): PaletteTokens => ({
    noteInk: resolveToken('--color-piano-roll-note-ink', '#fff0d6'),
    noteSelected: resolveToken('--color-piano-roll-note-selected', '#ffeed6'),
    noteGround: resolveToken('--color-piano-roll-note-ground', '#0b0908'),
    edgeShare: resolveToken('--piano-roll-note-edge-share', '80%'),
    ghostShare: resolveToken('--piano-roll-ghost-share', '42%'),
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

function labelInkFor(fill: Rgba): string {
    const [red, green, blue] = clampRgba(fill);
    const linear = (channel: number): number => {
        if (channel <= 0.04045) {
            return channel / 12.92;
        }
        return ((channel + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
    return luminance > BLACK_INK_LUMINANCE ? '#000000' : '#ffffff';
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
    const line = mixOklab(clip, LINE_SHARE_OF_CLIP, parseOpaque(tokens.noteInk, '#fff0d6'));

    const own = velocityRamp(line, ground);
    const chosen = velocityRamp(selected, ground);

    return {
        fills: own.fills,
        labelInks: own.labelInks,
        selectedFills: chosen.fills,
        selectedLabelInks: chosen.labelInks,
        edge: toCss(mixOklab(line, parseShare(tokens.edgeShare, 0.8), ground)),
        otherClipEdge: toCss(mixOklab(line, OTHER_CLIP_EDGE_SHARE, ground)),
        selectedEdge: toCss(selected),
        ghost: toCss(mixOklab(line, parseShare(tokens.ghostShare, 0.42), ground)),
    };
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
