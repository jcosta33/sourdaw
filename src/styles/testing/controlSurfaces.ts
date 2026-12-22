/**
 * The colours the control utilities in `main.css` paint, read from the shipped rules, for specs that
 * measure text and pointers against them in both themes.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { contrastRatio, mix, readThemeToken, type Theme } from './themeTokens';

const mainStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');

/** A colour as it is painted, named for the failure message. */
export type Painted = { readonly name: string; readonly color: string };

export type Surface = Painted;

export function tokenColor(theme: Theme, token: string): Painted {
    return { name: token, color: readThemeToken(theme, token) };
}

function utilityBody(utility: string): string {
    const body = new RegExp(`@utility ${utility} \\{([\\s\\S]*?)\\n\\}`, 'u').exec(mainStylesheet)?.[1];
    if (body === undefined) {
        throw new Error(`main.css has no utility named ${utility}`);
    }
    return body;
}

/** The tokens the utility's plain (not repeating) vertical gradient runs through. */
function gradientTokens(utility: string): string[] {
    const stops = /(?<!repeating-)linear-gradient\(\s*180deg,((?:[^()]|\([^()]*\))*)\)/u.exec(
        utilityBody(utility)
    )?.[1];
    if (stops === undefined) {
        throw new Error(`${utility} has no vertical gradient`);
    }
    return Array.from(stops.matchAll(/var\((--[\w-]+)\)/gu), (match) => match[1] ?? '');
}

export function gradientSurfaces(theme: Theme, utility: string): Surface[] {
    return gradientTokens(utility).map((token) => ({
        name: `${utility} ${token}`,
        color: readThemeToken(theme, token),
    }));
}

/** The light a key is given by its `--key-light` class; the utility's own default otherwise. */
export function keyLightToken(element: Element): string {
    for (const className of element.classList) {
        const token = /^\[--key-light:var\((--[\w-]+)\)\]$/u.exec(className)?.[1];
        if (token !== undefined) {
            return token;
        }
    }
    return '--color-lit';
}

/** A themed percentage token: the element's own override of it where it has one, else the theme's. */
function themedShare(theme: Theme, element: Element, token: string): number {
    const own = Array.from(element.classList, (className) =>
        className.startsWith(`[${token}:`) ? className.slice(token.length + 2, -1) : undefined
    ).find((value) => value !== undefined);
    const share = /^(\d+(?:\.\d+)?)%$/u.exec(own ?? readThemeToken(theme, token))?.[1];
    if (share === undefined) {
        throw new Error(`${token} is not a percentage`);
    }
    return Number(share) / 100;
}

/** A key that is on, at the brightest the light under it can be: its whole strength over the pressed ground. */
export function litKeySurface(theme: Theme, key: Element): Surface {
    const light = keyLightToken(key);
    const body = utilityBody('daw-key-on');
    const strength = /var\((--[\w-]+)\),\s*transparent\)/u.exec(body)?.[1];
    const ground = /transparent 75%\s*\),\s*var\((--[\w-]+)\)/u.exec(body)?.[1];
    if (strength === undefined || ground === undefined) {
        throw new Error('daw-key-on has no readable light and ground');
    }
    return {
        name: `daw-key-on ${ground} under ${light}`,
        color: mix(readThemeToken(theme, light), readThemeToken(theme, ground), themedShare(theme, key, strength)),
    };
}

/** `text-key-label` as the shipped rule mixes it on the given key. */
function keyLabelColor(theme: Theme, key: Element): Painted {
    const rule =
        /--color-key-label:\s*color-mix\(\s*in srgb,\s*var\(--key-light,\s*var\(--[\w-]+\)\)\s*var\((--[\w-]+)\),\s*var\((--[\w-]+)\)\s*\)/u.exec(
            mainStylesheet
        );
    const [, toneToken, baseToken] = rule ?? [];
    if (toneToken === undefined || baseToken === undefined) {
        throw new Error('main.css has no readable --color-key-label mix');
    }
    const light = keyLightToken(key);
    const tone = themedShare(theme, key, toneToken);
    return {
        name: `text-key-label (${light} at ${tone * 100}%)`,
        color: mix(readThemeToken(theme, light), readThemeToken(theme, baseToken), tone),
    };
}

/**
 * The colour a text class paints on an element of the key `key`, or `undefined` for a text class that
 * is not a colour.
 */
export function textColor(theme: Theme, className: string, key: Element): Painted | undefined {
    if (className === 'text-key-label') {
        return keyLabelColor(theme, key);
    }
    const arbitrary = /^text-\[var\((--[\w-]+)\)\]$/u.exec(className)?.[1];
    if (arbitrary !== undefined) {
        return tokenColor(theme, arbitrary);
    }
    const name = /^text-([a-z][a-z-]*)$/u.exec(className)?.[1];
    if (name === undefined) {
        return undefined;
    }
    try {
        return tokenColor(theme, `--color-${name}`);
    } catch {
        return undefined;
    }
}

/** Every surface on which `foreground` falls short of `minimum`, named with its measured ratio. */
export function shortfalls(theme: Theme, foreground: Painted, surfaces: readonly Surface[], minimum: number): string[] {
    return surfaces
        .map((surface) => ({ surface, ratio: contrastRatio(foreground.color, surface.color) }))
        .filter(({ ratio }) => ratio < minimum)
        .map(({ surface, ratio }) => `${theme}: ${foreground.name} on ${surface.name} is ${ratio.toFixed(2)}:1`);
}
