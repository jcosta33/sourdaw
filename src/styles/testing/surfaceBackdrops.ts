/**
 * The colours a `daw-*` surface utility really draws behind its text: its gradient layers
 * composited over one another, which the flat base token does not show.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { readThemeToken, type Theme } from './themeTokens';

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

type Colour = { readonly channels: readonly [number, number, number]; readonly alpha: number };

type Stop = { readonly colour: Colour; readonly position: number };

/** Split on commas that are not inside parentheses. */
function splitList(list: string): string[] {
    const items: string[] = [];
    let depth = 0;
    let item = '';
    for (const character of list) {
        if (character === '(') {
            depth += 1;
        } else if (character === ')') {
            depth -= 1;
        }
        if (character === ',' && depth === 0) {
            items.push(item.trim());
            item = '';
            continue;
        }
        item += character;
    }
    items.push(item.trim());
    return items;
}

function readColour(theme: Theme, value: string): Colour {
    if (value === 'transparent') {
        return { channels: [0, 0, 0], alpha: 0 };
    }
    const rgba = /^rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)$/u.exec(value);
    if (rgba !== null) {
        return { channels: [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])], alpha: Number(rgba[4]) };
    }
    const token = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
    const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu.exec(
        token === undefined ? value : readThemeToken(theme, token)
    );
    if (hex === null) {
        throw new Error(`Cannot read the colour ${value}`);
    }
    return {
        channels: [
            Number.parseInt(hex[1] ?? '', 16),
            Number.parseInt(hex[2] ?? '', 16),
            Number.parseInt(hex[3] ?? '', 16),
        ],
        alpha: 1,
    };
}

/** A layer is a top-to-bottom gradient, or the flat colour under the gradients. */
function readLayer(theme: Theme, layer: string): Stop[] {
    const gradient = /^linear-gradient\(([\s\S]*)\)$/u.exec(layer)?.[1];
    if (gradient === undefined) {
        return [{ colour: readColour(theme, layer), position: 0 }];
    }
    const [direction, ...stops] = splitList(gradient);
    if (direction !== '180deg') {
        throw new Error(`Only a top-to-bottom gradient is read, not ${layer}`);
    }
    return stops.map((stop, index) => {
        const [, colour = stop, percent] = /^([\s\S]*?)(?:\s+([\d.]+)%)?$/u.exec(stop) ?? [];
        const isEnd = index === 0 || index === stops.length - 1;
        if (percent === undefined && !isEnd) {
            throw new Error(`Give the middle stop a position in ${layer}`);
        }
        const impliedPosition = index === 0 ? 0 : 100;
        return {
            colour: readColour(theme, colour),
            position: percent === undefined ? impliedPosition : Number(percent),
        };
    });
}

/** The layer's colour at one height, interpolated with premultiplied alpha as CSS does. */
function colourAt(stops: readonly Stop[], position: number): Colour {
    const after = stops.findIndex((stop) => stop.position >= position);
    const next = stops[after] ?? stops.at(-1);
    const previous = stops[after - 1] ?? next;
    if (next === undefined || previous === undefined) {
        throw new Error('A background layer has no colour');
    }
    const span = next.position - previous.position;
    const share = span === 0 ? 1 : (position - previous.position) / span;
    const alpha = previous.colour.alpha * (1 - share) + next.colour.alpha * share;
    const channel = (index: 0 | 1 | 2): number => {
        if (alpha === 0) {
            return 0;
        }
        const from = previous.colour.channels[index] * previous.colour.alpha;
        const to = next.colour.channels[index] * next.colour.alpha;
        return (from * (1 - share) + to * share) / alpha;
    };
    return { channels: [channel(0), channel(1), channel(2)], alpha };
}

function toHex(channels: readonly number[]): string {
    return `#${channels.map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The composited colour at every stop height. Between two stops the colour moves in a straight
 * line, so the lightest and darkest the surface gets are among these.
 */
export function surfaceBackdrops(theme: Theme, utility: string): string[] {
    const body = gradientUtilities.get(utility);
    const background = /(?:^|;)\s*background\s*:\s*([^;]+);/u.exec(body ?? '')?.[1];
    if (background === undefined) {
        throw new Error(`main.css has no ${utility} utility with a gradient background`);
    }
    const layers = splitList(background).map((layer) => readLayer(theme, layer));
    const heights = new Set(layers.flatMap((stops) => stops.map((stop) => stop.position)));
    return [...heights].map((height) => {
        let composite: Colour | undefined;
        for (const stops of layers.toReversed()) {
            const top = colourAt(stops, height);
            if (composite === undefined) {
                if (top.alpha !== 1) {
                    throw new Error(`The bottom layer of ${utility} is not opaque`);
                }
                composite = top;
                continue;
            }
            const under: Colour = composite;
            const blend = (index: 0 | 1 | 2): number =>
                top.channels[index] * top.alpha + under.channels[index] * (1 - top.alpha);
            composite = { channels: [blend(0), blend(1), blend(2)], alpha: 1 };
        }
        if (composite === undefined) {
            throw new Error(`${utility} has no background layer`);
        }
        return toHex(composite.channels);
    });
}
