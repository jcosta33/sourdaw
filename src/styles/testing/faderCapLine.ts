/**
 * What the fader cap's line lies on, computed from the cap's own gradient: the line, one pixel above it and one
 * below, each also under the side shade. Nothing here names a shade or a position.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { readColour } from './surfaceBackdrops';
import { mix, type Theme } from './themeTokens';

import type { Painted, Surface } from './controlSurfaces';

const mainStylesheet = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8').replaceAll(
    /\/\*[\s\S]*?\*\//gu,
    ''
);

type Stop = { readonly at: number; readonly colour: string };

/** The comma-separated parts of a list, not split inside brackets. */
function parts(list: string): string[] {
    const found: string[] = [];
    let depth = 0;
    let part = '';
    for (const character of list) {
        if (character === ',' && depth === 0) {
            found.push(part.trim());
            part = '';
            continue;
        }
        depth += character === '(' ? 1 : 0;
        depth -= character === ')' ? 1 : 0;
        part += character;
    }
    found.push(part.trim());
    return found;
}

/** The colour stops of the cap's bottom layer, each with its distance from the top. */
function faceStops(theme: Theme, layer: string): Stop[] {
    const [direction, ...stops] = parts(layer.slice('linear-gradient('.length, -1));
    if (direction !== '180deg' || stops.length < 2) {
        throw new Error(`The cap's face is not a top-to-bottom gradient: ${layer}`);
    }
    return stops.map((stop) => {
        const [, colour, at] = /^(var\(--[\w-]+\))\s+([\d.]+)(?:px)?$/u.exec(stop) ?? [];
        if (colour === undefined || at === undefined) {
            throw new Error(`Cannot read the cap stop ${stop}`);
        }
        return { at: Number(at), colour: readColour(theme, colour).hex };
    });
}

function shadeAt(stops: readonly Stop[], at: number): string {
    const after = stops.findIndex((stop) => stop.at >= at);
    const lower = stops[after - 1];
    const upper = stops[after];
    if (lower === undefined || upper === undefined) {
        throw new Error(`The cap's face has no shade at ${at}px`);
    }
    return mix(upper.colour, lower.colour, (at - lower.at) / (upper.at - lower.at));
}

/** The cap's own line colour, written as a Tailwind arbitrary value: a token, or a token tinted with white. */
function ownLine(theme: Theme, face: Element): Painted | undefined {
    for (const name of face.classList) {
        const value = /^\[--fader-line:(.+)\]$/u.exec(name)?.[1]?.replaceAll('_', ' ');
        if (value === undefined) {
            continue;
        }
        const [, token, share] = /^color-mix\(in srgb,(var\(--[\w-]+\)) (\d+)%,white\)$/u.exec(value) ?? [];
        if (token === undefined || share === undefined) {
            throw new Error(`Cannot read the cap line's colour: ${value}`);
        }
        return { name: value, color: mix(readColour(theme, token).hex, '#ffffff', Number(share) / 100) };
    }
    return undefined;
}

/** The line a fader cap paints and the shades next to it. `face` is the drawn cap, for its own line colour. */
export function faderCapLine(theme: Theme, face: Element): { line: Painted; surfaces: Surface[] } {
    const rule = /@utility daw-fader-cap \{([\s\S]*?)\n\}/u.exec(mainStylesheet)?.[1] ?? '';
    const background = /background:\s*([^;]+);/u.exec(rule.split('@media')[0] ?? '')?.[1];
    if (background === undefined || !face.classList.contains('daw-fader-cap')) {
        throw new Error('The fader cap does not paint with daw-fader-cap');
    }
    const [lineLayer, sideLayer, faceLayer, ...rest] = parts(background.replaceAll(/\s+/gu, ' '));
    const [, from, painted, to] =
        /transparent ([\d.]+)px, (var\(.+\)) 0 ([\d.]+)px, transparent 0 ?\)$/u.exec(lineLayer ?? '') ?? [];
    const side = /(var\(--[\w-]+\))/u.exec(sideLayer ?? '')?.[1];
    if (from === undefined || painted === undefined || to === undefined || side === undefined || rest.length > 0) {
        throw new Error('Cannot tell the layers of the fader cap apart');
    }
    if (faceLayer === undefined) {
        throw new Error('The fader cap has no face');
    }

    const fallback = /^var\(--fader-line, (var\(--[\w-]+\))\)$/u.exec(painted)?.[1];
    if (fallback === undefined) {
        throw new Error(`Cannot read the cap line's colour: ${painted}`);
    }
    const line = ownLine(theme, face) ?? { name: fallback, color: readColour(theme, fallback).hex };

    const stops = faceStops(theme, faceLayer);
    const first = Number(from) - 1;
    const last = Number(to) + 1;
    const positions = [first, ...stops.map((stop) => stop.at).filter((at) => at > first && at < last), last];
    const shade = readColour(theme, side);

    return {
        line,
        surfaces: positions.flatMap((at) => {
            const color = shadeAt(stops, at);
            return [
                { name: `cap at ${at}px`, color },
                { name: `cap side at ${at}px`, color: mix(shade.hex, color, shade.alpha) },
            ];
        }),
    };
}
