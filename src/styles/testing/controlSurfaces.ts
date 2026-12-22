/**
 * The colours the control utilities in `main.css` paint, read from the shipped rules, for specs that
 * measure text and pointers against them in both themes.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { contrastRatio, mix, readThemeToken, type Theme } from './themeTokens';

const mainStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');

export type Surface = { readonly name: string; readonly color: string };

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

/** A key that is on, at the brightest the light under it can be: its whole alpha over the pressed ground. */
export function litKeySurface(theme: Theme, keyLightToken: string): Surface {
    const body = utilityBody('daw-key-on');
    const alpha = /(\d+)%, transparent\)/u.exec(body)?.[1];
    const ground = /transparent 75%\s*\),\s*var\((--[\w-]+)\)/u.exec(body)?.[1];
    if (alpha === undefined || ground === undefined) {
        throw new Error('daw-key-on has no readable light and ground');
    }
    return {
        name: `daw-key-on ${ground} under ${keyLightToken}`,
        color: mix(readThemeToken(theme, keyLightToken), readThemeToken(theme, ground), Number(alpha) / 100),
    };
}

/** The colour token a text colour class paints, or `undefined` for a text class that is not a colour. */
export function textColorToken(theme: Theme, className: string): string | undefined {
    const arbitrary = /^text-\[var\((--[\w-]+)\)\]$/u.exec(className)?.[1];
    if (arbitrary !== undefined) {
        return arbitrary;
    }
    const name = /^text-([a-z][a-z-]*)$/u.exec(className)?.[1];
    if (name === undefined) {
        return undefined;
    }
    const token = `--color-${name}`;
    try {
        readThemeToken(theme, token);
    } catch {
        return undefined;
    }
    return token;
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

/** Every surface on which `foreground` falls short of `minimum`, named with its measured ratio. */
export function shortfalls(theme: Theme, foreground: string, surfaces: readonly Surface[], minimum: number): string[] {
    const color = readThemeToken(theme, foreground);
    return surfaces
        .map((surface) => ({ surface, ratio: contrastRatio(color, surface.color) }))
        .filter(({ ratio }) => ratio < minimum)
        .map(({ surface, ratio }) => `${theme}: ${foreground} on ${surface.name} is ${ratio.toFixed(2)}:1`);
}
