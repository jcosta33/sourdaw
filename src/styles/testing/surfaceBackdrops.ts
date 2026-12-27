/**
 * The colours a `daw-*` surface utility really draws behind its text: its gradient layers
 * composited over one another, which the flat base token does not show.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { mix, readThemeToken, type Theme } from './themeTokens';

const mainStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8').replaceAll(
    /\/\*[\s\S]*?\*\//gu,
    ''
);

const gradientUtilities: ReadonlyMap<string, string> = new Map(
    Array.from(mainStylesheet.matchAll(/@utility (daw-[\w-]+)\s*\{([^}]*)\}/gu))
        .map((match): [string, string] => [match[1] ?? '', match[2] ?? ''])
        .filter(([, body]) => body.includes('gradient('))
);

export const gradientSurfaceNames: readonly string[] = [...gradientUtilities.keys()];

type Colour = { readonly hex: string; readonly alpha: number };

/** A layer drawn from its top colour to its bottom colour. A flat layer has both the same. */
type Layer = readonly [Colour, Colour];

const COLOUR = String.raw`rgba?\([^)]*\)|var\(--[\w-]+\)`;
const FLAT = new RegExp(`^(${COLOUR})$`, 'u');
const TOP_TO_BOTTOM = new RegExp(
    String.raw`^linear-gradient\(\s*180deg,\s*(${COLOUR})(?:\s+0%)?,\s*(${COLOUR})(?:\s+100%)?\s*\)$`,
    'u'
);

/** `rgba(r, g, b, a)` and `rgb(r g b / a)`. */
const RGBA = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*[,/]\s*(\d*\.?\d+)\s*\)$/u;

/**
 * A `var()` of an opaque hex, a translucent token, or either written out. `transparent` throws unless the caller
 * names the token it expects to be transparent: an unexpected one would otherwise pass as adding nothing.
 */
export function readColour(theme: Theme, value: string, transparentTokens: readonly string[] = []): Colour {
    const token = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
    const written = token === undefined ? value : readThemeToken(theme, token);
    if (written === 'transparent') {
        if (token === undefined || !transparentTokens.includes(token)) {
            throw new Error(`${value} is transparent, which no caller expects here`);
        }
        return { hex: '#000000', alpha: 0 };
    }
    if (/^#[\da-f]{6}$/iu.test(written)) {
        return { hex: written, alpha: 1 };
    }
    const [, red, green, blue, alpha] = RGBA.exec(written) ?? [];
    if (red === undefined || green === undefined || blue === undefined || alpha === undefined) {
        throw new Error(`Cannot read the colour ${value}`);
    }
    const hex = [red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('');
    return { hex: `#${hex}`, alpha: Number(alpha) };
}

function readLayer(theme: Theme, layer: string, transparentTokens: readonly string[]): Layer {
    const flat = FLAT.exec(layer)?.[1];
    if (flat !== undefined) {
        const colour = readColour(theme, flat, transparentTokens);
        return [colour, colour];
    }
    const [, top, bottom] = TOP_TO_BOTTOM.exec(layer) ?? [];
    if (top === undefined || bottom === undefined) {
        throw new Error(`Expected a flat colour or a two-stop top-to-bottom gradient, not ${layer}`);
    }
    return [readColour(theme, top, transparentTokens), readColour(theme, bottom, transparentTokens)];
}

/**
 * The composited colour at the top and at the bottom; in between it moves in a straight line.
 * `transparentTokens` names the tokens the caller expects to be transparent in this theme.
 */
export function surfaceBackdrops(theme: Theme, utility: string, transparentTokens: readonly string[] = []): string[] {
    const background = /(?:^|;)\s*background\s*:\s*([^;]+);/u.exec(gradientUtilities.get(utility) ?? '')?.[1];
    if (background === undefined) {
        throw new Error(`main.css has no ${utility} utility with a gradient background`);
    }
    // A layer starts at a gradient, or is the flat token colour that ends the list. The first is on top.
    const layers = background
        .trim()
        .split(/,\s*(?=linear-gradient\(|var\(--[\w-]+\)$)/u)
        .map((layer) => readLayer(theme, layer.trim(), transparentTokens));
    const [base, ...overlays] = layers.toReversed();
    if (base === undefined || base.some((colour) => colour.alpha !== 1)) {
        throw new Error(`The bottom layer of ${utility} is not opaque`);
    }
    return ([0, 1] as const).map((end) =>
        overlays.reduce((under, overlay) => mix(overlay[end].hex, under, overlay[end].alpha), base[end].hex)
    );
}
