/**
 * Read `tokens.css` one theme at a time, for specs that measure the shipped colours.
 * Light inherits every declaration that `:root.light` does not override.
 */

import { readStylesheet } from './readStylesheet';

export type Theme = 'dark' | 'light';

export const THEMES: readonly Theme[] = ['dark', 'light'];

const tokensStylesheet = readStylesheet('src/styles/tokens.css').replaceAll(/\/\*[\s\S]*?\*\//gu, '');

function declarationsIn(blockStart: RegExp): ReadonlyMap<string, string> {
    const blocks = Array.from(tokensStylesheet.matchAll(blockStart), (match) => match[1] ?? '');
    if (blocks.length === 0) {
        throw new Error(`tokens.css has no block matching ${blockStart.source}`);
    }
    return new Map(
        blocks.flatMap((block) =>
            Array.from(block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu), (match): [string, string] => [
                match[1] ?? '',
                (match[2] ?? '').trim(),
            ])
        )
    );
}

export const darkDeclarations = declarationsIn(/^@theme\s*\{([^}]*)\}/gmu);
export const lightDeclarations = declarationsIn(/^:root\.light\s*\{([^}]*)\}/gmu);

/** The token's value in one theme, with `var()` references followed within that theme. */
export function readThemeToken(theme: Theme, name: string): string {
    const override = theme === 'light' ? lightDeclarations.get(name) : undefined;
    const value = override ?? darkDeclarations.get(name);
    if (value === undefined) {
        throw new Error(`tokens.css does not define ${name}`);
    }
    const reference = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
    return reference === undefined ? value : readThemeToken(theme, reference);
}

function luminance(hex: string): number {
    const channels = /^#([\da-f]{6})$/iu.exec(hex)?.[1];
    if (channels === undefined) {
        throw new Error(`Expected a six-digit hex colour, received ${hex}`);
    }
    const [red = 0, green = 0, blue = 0] = linearChannels(channels);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function linearChannels(channels: string): number[] {
    return [0, 2, 4].map((offset) => {
        const value = Number.parseInt(channels.slice(offset, offset + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
}

/** A fill's strength, written as a number or as a theme token holding a percentage. */
export function alphaOf(theme: Theme, strength: string): number {
    const token = /^\((--[\w-]+)\)$/u.exec(strength)?.[1];
    if (token === undefined) {
        return Number(strength) / 100;
    }
    const percent = /^(\d+)%$/u.exec(readThemeToken(theme, token))?.[1];
    if (percent === undefined) {
        throw new Error(`${token} is not a whole percentage in ${theme}`);
    }
    return Number(percent) / 100;
}

/** `top` at `alpha` over an opaque `under`, as the browser composites a tint. */
export function mix(top: string, under: string, alpha: number): string {
    const channels = [1, 3, 5].map((offset) => {
        const value =
            Number.parseInt(top.slice(offset, offset + 2), 16) * alpha +
            Number.parseInt(under.slice(offset, offset + 2), 16) * (1 - alpha);
        return Math.round(value).toString(16).padStart(2, '0');
    });
    return `#${channels.join('')}`;
}

/** WCAG 2 contrast ratio between two opaque colours. */
export function contrastRatio(first: string, second: string): number {
    const [lighter = 0, darker = 0] = [luminance(first), luminance(second)].sort((a, b) => b - a);
    return (lighter + 0.05) / (darker + 0.05);
}

function oklab(hex: string): readonly [number, number, number] {
    const channels = /^#([\da-f]{6})$/iu.exec(hex)?.[1];
    if (channels === undefined) {
        throw new Error(`Expected a six-digit hex colour, received ${hex}`);
    }
    const [red = 0, green = 0, blue = 0] = linearChannels(channels);
    const long = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
    const medium = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
    const short = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
    return [
        0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short,
        1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short,
        0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short,
    ];
}

/**
 * `oklch(from hex L C h)`: the colour's hue at another lightness and chroma, channels clipped to sRGB as the
 * browser paints them. An omitted value keeps the colour's own.
 */
export function withLightnessAndChroma(hex: string, lightness?: number, chroma?: number): string {
    if (lightness === undefined && chroma === undefined) {
        return hex;
    }
    const [ownLightness, a, b] = oklab(hex);
    const hue = Math.atan2(b, a);
    const level = lightness ?? ownLightness;
    const strength = chroma ?? Math.hypot(a, b);
    return hexFromOklab(level, strength * Math.cos(hue), strength * Math.sin(hue));
}

/** `top` at `alpha` mixed into `under` in OKLab, as CSS `color-mix(in oklab, …)` does for opaque colours. */
export function mixInOklab(top: string, under: string, alpha: number): string {
    const [topLightness, topA, topB] = oklab(top);
    const [underLightness, underA, underB] = oklab(under);
    return hexFromOklab(
        topLightness * alpha + underLightness * (1 - alpha),
        topA * alpha + underA * (1 - alpha),
        topB * alpha + underB * (1 - alpha)
    );
}

function hexFromOklab(level: number, green: number, blue: number): string {
    const long = (level + 0.3963377774 * green + 0.2158037573 * blue) ** 3;
    const medium = (level - 0.1055613458 * green - 0.0638541728 * blue) ** 3;
    const short = (level - 0.0894841775 * green - 1.291485548 * blue) ** 3;
    const linear = [
        4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
        -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
        -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
    ];
    const channels = linear.map((channel) => {
        const clipped = Math.min(1, Math.max(0, channel));
        const encoded = clipped <= 0.0031308 ? clipped * 12.92 : 1.055 * clipped ** (1 / 2.4) - 0.055;
        return Math.round(encoded * 255)
            .toString(16)
            .padStart(2, '0');
    });
    return `#${channels.join('')}`;
}

/** The OKLab lightness of a colour, the `l` that `oklch(from …)` reads. */
export function lightnessOf(hex: string): number {
    return oklab(hex)[0];
}

/** The OKLCH hue of a colour, in degrees. */
export function hueOf(hex: string): number {
    const [, a, b] = oklab(hex);
    return (Math.atan2(b, a) * 180) / Math.PI;
}

/** The OKLCH chroma of a colour: how strong it looks. */
export function chromaOf(hex: string): number {
    const [, a, b] = oklab(hex);
    return Math.hypot(a, b);
}

/** Euclidean OKLab distance, times 100. */
export function colorDistance(first: string, second: string): number {
    const [firstL, firstA, firstB] = oklab(first);
    const [secondL, secondA, secondB] = oklab(second);
    return 100 * Math.hypot(firstL - secondL, firstA - secondA, firstB - secondB);
}
