/**
 * Read `tokens.css` one theme at a time, for specs that measure the shipped colours.
 * Light inherits every declaration that `:root.light` does not override.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type Theme = 'dark' | 'light';

export const THEMES: readonly Theme[] = ['dark', 'light'];

const tokensStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8').replaceAll(
    /\/\*[\s\S]*?\*\//gu,
    ''
);

function declarationsIn(blockStart: RegExp): ReadonlyMap<string, string> {
    const block = blockStart.exec(tokensStylesheet)?.[1];
    if (block === undefined) {
        throw new Error(`tokens.css has no block matching ${blockStart.source}`);
    }
    return new Map(
        Array.from(block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu), (match): [string, string] => [
            match[1] ?? '',
            (match[2] ?? '').trim(),
        ])
    );
}

export const darkDeclarations = declarationsIn(/^@theme\s*\{([^}]*)\}/mu);
export const lightDeclarations = declarationsIn(/^:root\.light\s*\{([^}]*)\}/mu);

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

/** Euclidean OKLab distance, times 100. */
export function colorDistance(first: string, second: string): number {
    const [firstL, firstA, firstB] = oklab(first);
    const [secondL, secondA, secondB] = oklab(second);
    return 100 * Math.hypot(firstL - secondL, firstA - secondA, firstB - secondB);
}
