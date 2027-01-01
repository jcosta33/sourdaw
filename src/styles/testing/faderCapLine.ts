/**
 * What a fader cap's line lies on, computed from the cap's own gradient: the line, one pixel to each side of it,
 * and on the standing cap also under the side shade. Nothing here names a shade or a position.
 */

import { cssList, ownValue, type Painted, type Surface } from './controlSurfaces';
import { readStylesheet } from './readStylesheet';
import { readColour } from './surfaceBackdrops';
import { mix, type Theme } from './themeTokens';

const mainStylesheet = readStylesheet('src/styles/main.css').replaceAll(/\/\*[\s\S]*?\*\//gu, '');

type Stop = { readonly at: number; readonly colour: string };

/** The colour stops of the cap's bottom layer, each with its distance from where the gradient starts. */
function faceStops(theme: Theme, layer: string, expected: '90deg' | '180deg'): Stop[] {
    const [direction, ...stops] = cssList(layer.slice('linear-gradient('.length, -1));
    if (direction !== expected || stops.length < 2) {
        throw new Error(`The cap's face is not a ${expected} gradient: ${layer}`);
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
    // Throws on a variant prefix or `!`, which would paint a line other than the one measured.
    const value = ownValue(face, '--fader-line')?.replaceAll('_', ' ');
    if (value === undefined) {
        return undefined;
    }
    const [, token, share] = /^color-mix\(in srgb,(var\(--[\w-]+\)) (\d+)%,white\)$/u.exec(value) ?? [];
    if (token === undefined || share === undefined) {
        throw new Error(`Cannot read the cap line's colour: ${value}`);
    }
    return { name: value, color: mix(readColour(theme, token).hex, '#ffffff', Number(share) / 100) };
}

/** The layers of the background the utility paints the face with, outside forced colours. */
function capLayers(utility: string, face: Element): string[] {
    const rule = new RegExp(`@utility ${utility} \\{([\\s\\S]*?)\\n\\}`, 'u').exec(mainStylesheet)?.[1] ?? '';
    const background = /background:\s*([^;]+);/u.exec(rule.split('@media')[0] ?? '')?.[1];
    if (background === undefined || !face.classList.contains(utility)) {
        throw new Error(`The fader cap does not paint with ${utility}`);
    }
    return cssList(background.replaceAll(/\s+/gu, ' '));
}

/** Where the line layer draws the line, and the token it takes where no caller sets another. */
function lineOf(layer: string | undefined): { from: number; to: number; fallback: string } {
    const [, from, painted, to] =
        /transparent ([\d.]+)px, (var\(.+\)) 0 ([\d.]+)px, transparent 0 ?\)$/u.exec(layer ?? '') ?? [];
    if (from === undefined || painted === undefined || to === undefined) {
        throw new Error('Cannot find the line of the fader cap');
    }
    const fallback = /^var\(--fader-line, (var\(--[\w-]+\))\)$/u.exec(painted)?.[1];
    if (fallback === undefined) {
        throw new Error(`Cannot read the cap line's colour: ${painted}`);
    }
    return { from: Number(from), to: Number(to), fallback };
}

/** The line's two sides, one pixel out, and every stop between them. */
function positionsRound({ from, to }: { from: number; to: number }, stops: readonly Stop[]): number[] {
    const first = from - 1;
    const last = to + 1;
    return [first, ...stops.map((stop) => stop.at).filter((at) => at > first && at < last), last];
}

/** The line a fader cap paints and the shades next to it. `face` is the drawn cap, for its own line colour. */
export function faderCapLine(theme: Theme, face: Element): { line: Painted; surfaces: Surface[] } {
    const [lineLayer, sideLayer, faceLayer, ...rest] = capLayers('daw-fader-cap', face);
    const painted = lineOf(lineLayer);
    const side = /(var\(--[\w-]+\))/u.exec(sideLayer ?? '')?.[1];
    if (side === undefined || rest.length > 0) {
        throw new Error('Cannot tell the layers of the fader cap apart');
    }
    if (faceLayer === undefined) {
        throw new Error('The fader cap has no face');
    }

    const line = ownLine(theme, face) ?? { name: painted.fallback, color: readColour(theme, painted.fallback).hex };
    const stops = faceStops(theme, faceLayer, '180deg');
    const shade = readColour(theme, side);

    return {
        line,
        surfaces: positionsRound(painted, stops).flatMap((at) => {
            const color = shadeAt(stops, at);
            return [
                { name: `cap at ${at}px`, color },
                { name: `cap side at ${at}px`, color: mix(shade.hex, color, shade.alpha) },
            ];
        }),
    };
}

/**
 * The line the lying cap paints and the shades next to it across the cap's middle. Its lit upper and dark lower
 * edges are thin bands at the line's two ends, and are not among them.
 */
export function lyingFaderCapLine(theme: Theme, face: Element): { line: Painted; surfaces: Surface[] } {
    const [lineLayer, veilLayer, , faceLayer, ...rest] = capLayers('daw-fader-cap-lying', face);
    const painted = lineOf(lineLayer);
    if (veilLayer?.includes('var(--fader-veil, transparent)') !== true || faceLayer === undefined || rest.length > 0) {
        throw new Error('Cannot tell the layers of the lying fader cap apart');
    }
    // The disabled state's own line is measured apart; any other class on the cap would repaint this one unread.
    const override = Array.from(face.classList).find(
        (name) => name.includes('--fader-line:') && !name.startsWith('group-data-[disabled]/thumb:')
    );
    if (override !== undefined) {
        throw new Error(`The lying cap's line is overridden by ${override}`);
    }
    const stops = faceStops(theme, faceLayer, '90deg');

    return {
        line: { name: painted.fallback, color: readColour(theme, painted.fallback).hex },
        surfaces: positionsRound(painted, stops).map((at) => ({ name: `cap at ${at}px`, color: shadeAt(stops, at) })),
    };
}
