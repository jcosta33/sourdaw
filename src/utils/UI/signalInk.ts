/** Colour parsing and mixing for surfaces that draw track colours themselves. */

/** sRGB channels and alpha, each 0..1. */
export type Rgba = readonly [number, number, number, number];

type Oklab = { lightness: number; a: number; b: number };

const UNPARSABLE_CHANNEL = 0.4;
const SIGNAL_MIN_LIGHTNESS = 0.6;
// Names must stay readable on the body a clip mixes from this colour.
const SIGNAL_MAX_LIGHTNESS = 0.72;
const SIGNAL_MAX_CHROMA = 0.19;

const OKLCH_PATTERN = /oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)/;
const RGB_PATTERN = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/;
const HEX_PATTERN = /^#?([\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i;

/** A number, or a percentage of one. */
function parseUnit(value: string): number {
    const number = parseFloat(value);
    return value.endsWith('%') ? number / 100 : number;
}

// Both curves keep the sign, so a colour outside sRGB survives being parsed and mixed, as in CSS.
function encodeChannel(linear: number): number {
    const size = Math.abs(linear);
    const value = size <= 0.0031308 ? 12.92 * size : 1.055 * size ** (1 / 2.4) - 0.055;
    return Math.sign(linear) * value;
}

function decodeChannel(value: number): number {
    const size = Math.abs(value);
    const linear = size <= 0.04045 ? size / 12.92 : ((size + 0.055) / 1.055) ** 2.4;
    return Math.sign(value) * linear;
}

/** The colour as it can be drawn, every channel from 0 to 1. */
export function clampRgba([red, green, blue, alpha]: Rgba): [number, number, number, number] {
    const clamp = (channel: number): number => Math.max(0, Math.min(1, channel));
    return [clamp(red), clamp(green), clamp(blue), clamp(alpha)];
}

function oklabToRgba({ lightness, a, b }: Oklab, alpha: number): Rgba {
    const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
    return [
        encodeChannel(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
        encodeChannel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
        encodeChannel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
        alpha,
    ];
}

export function rgbaToOklab([red, green, blue]: Rgba): Oklab {
    const r = decodeChannel(red);
    const g = decodeChannel(green);
    const b = decodeChannel(blue);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return {
        lightness: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    };
}

function parseHex(digits: string): Rgba {
    const pairs = digits.length === 3 ? Array.from(digits, (digit) => digit + digit) : (digits.match(/../g) ?? []);
    const [red = 0, green = 0, blue = 0, alpha = 255] = pairs.map((pair) => parseInt(pair, 16));
    return [red / 255, green / 255, blue / 255, alpha / 255];
}

/** A `#` colour, or null for anything else. */
function parseHexColor(color: string): Rgba | null {
    const digits = HEX_PATTERN.exec(color)?.[1];
    return digits === undefined ? null : parseHex(digits);
}

/**
 * Reads hex, `rgb()`/`rgba()` and `oklch()` colours; null for anything else. A colour outside sRGB
 * keeps channels below 0 or above 1: clamp it where it is drawn.
 */
export function parseCssColor(color: string): Rgba | null {
    const oklch = OKLCH_PATTERN.exec(color);
    if (oklch) {
        const [, lightness = '0', chroma = '0', hue = '0', alpha = '1'] = oklch;
        const radians = parseFloat(hue) * (Math.PI / 180);
        const c = parseFloat(chroma);
        return oklabToRgba(
            { lightness: parseUnit(lightness), a: c * Math.cos(radians), b: c * Math.sin(radians) },
            parseUnit(alpha)
        );
    }
    const rgb = RGB_PATTERN.exec(color.trim());
    if (rgb) {
        const [, red = '0', green = '0', blue = '0', alpha = '1'] = rgb;
        return [parseFloat(red) / 255, parseFloat(green) / 255, parseFloat(blue) / 255, parseUnit(alpha)];
    }
    return parseHexColor(color.trim());
}

/** The colour's drawable channels at the given alpha; an unparsable colour is a neutral grey. */
export function colorToRgba(color: string, alpha = 1): [number, number, number, number] {
    const parsed = parseCssColor(color);
    if (!parsed) {
        return [UNPARSABLE_CHANNEL, UNPARSABLE_CHANNEL, UNPARSABLE_CHANNEL, alpha];
    }
    const [red, green, blue] = clampRgba(parsed);
    return [red, green, blue, alpha];
}

/** `color-mix(in oklab, a weightOfA, b)`. */
export function mixOklab(a: Rgba, weightOfA: number, b: Rgba): Rgba {
    const first = rgbaToOklab(a);
    const second = rgbaToOklab(b);
    const mix = (from: number, to: number): number => from * weightOfA + to * (1 - weightOfA);
    return oklabToRgba(
        { lightness: mix(first.lightness, second.lightness), a: mix(first.a, second.a), b: mix(first.b, second.b) },
        mix(a[3], b[3])
    );
}

/** The colour with its chroma multiplied by `factor`; lightness and hue are kept. */
export function scaleChroma(color: Rgba, factor: number): Rgba {
    const { lightness, a, b } = rgbaToOklab(color);
    return oklabToRgba({ lightness, a: a * factor, b: b * factor }, color[3]);
}

/** The colour with its OKLab chroma brought down to `limit`; one within it is returned as it is. */
export function limitChroma(color: Rgba, limit: number): Rgba {
    const { a, b } = rgbaToOklab(color);
    const chroma = Math.hypot(a, b);
    return chroma > limit ? scaleChroma(color, limit / chroma) : color;
}

/** The distance between two colours in OKLab, times 100; about 2 is barely visible. */
export function separationOklab(first: Rgba, second: Rgba): number {
    const one = rgbaToOklab(first);
    const other = rgbaToOklab(second);
    return 100 * Math.hypot(one.lightness - other.lightness, one.a - other.a, one.b - other.b);
}

/** The colour with its OKLab lightness multiplied by `factor`. */
export function scaleLightness(color: Rgba, factor: number): Rgba {
    const { lightness, a, b } = rgbaToOklab(color);
    return oklabToRgba({ lightness: lightness * factor, a, b }, color[3]);
}

/**
 * Brings a track colour into the lightness range where it reads as a signal on a near-black or
 * pale ground, keeping its hue. The stock palette is too dark to survive being mixed into the
 * background. A colour outside sRGB is lifted from its clamped form, which is the look sections,
 * chords and markers have. Unparsable input is returned unchanged.
 */
export function liftSignalColor(color: string): string {
    const parsed = parseCssColor(color);
    if (!parsed) {
        return color;
    }
    const { lightness, a, b } = rgbaToOklab(clampRgba(parsed));
    const lifted = Math.min(Math.max(lightness, SIGNAL_MIN_LIGHTNESS), SIGNAL_MAX_LIGHTNESS);
    const chroma = Math.hypot(a, b);
    const scale = lightness > 0 ? lifted / lightness : 1;
    const liftedChroma = Math.min(chroma * scale, SIGNAL_MAX_CHROMA);
    const hue = (Math.atan2(b, a) * (180 / Math.PI) + 360) % 360;
    const alpha = parsed[3] < 1 ? ` / ${parsed[3].toFixed(3)}` : '';
    return `oklch(${lifted.toFixed(4)} ${liftedChroma.toFixed(4)} ${hue.toFixed(2)}${alpha})`;
}
