/**
 * The track colours Sourdaw ships and every other colour a track can take, and what a mixed track mark
 * comes to in a theme.
 */

import { readStylesheet } from '#/styles/testing/readStylesheet';
import { mix, readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, mixOklab, parseCssColor, rgbaToOklab, type Rgba, scaleLightness } from '#/utils/UI/signalInk';

const TRACK_MARK = /^oklch\(from (.+) clamp\(var\((--[\w-]+)\), l, var\((--[\w-]+)\)\) c h\)$/u;
const COLOR_MIX = /^color-mix\(in oklab, (.+) (\d+)%, var\((--[\w-]+)\)\)$/u;
const TOKEN = /^var\((--[\w-]+)\)$/u;
export const SRGB = /^color\(srgb (\S+) (\S+) (\S+)\)$/u;

// All of OKLCH in coarse steps: lightness to 1, chroma to 0.4, every hue.
const LIGHTNESSES = Array.from({ length: 21 }, (_, step) => step / 20);
const CHROMAS = Array.from({ length: 9 }, (_, step) => step / 20);
const HUES = Array.from({ length: 24 }, (_, step) => step * 15);
export const OKLCH_SWEEP = LIGHTNESSES.flatMap((lightness) =>
    CHROMAS.flatMap((chroma) => HUES.map((hue) => `oklch(${lightness} ${chroma} ${hue})`))
);

const DEMO_TRACK_SOURCES = [
    'amberCrumb/createAmberCrumbBuses',
    'amberCrumb/createAmberCrumbTracks',
    'concretePulse/createConcretePulseShowcase',
    'concretePulse/createConcretePulseTracks',
    'glassCanopy/createGlassCanopyBuses',
    'glassCanopy/createGlassCanopyTracks',
    'nebulaDrift/createNebulaDriftTracks',
];

/** The colours a new track takes, read from their source: a spec may not import another module's internals. */
export function newTrackColors(): string[] {
    const source = readStylesheet('src/modules/Arrangement/models/ColorPalette.ts');
    const palette = /TRACK_COLOR_PALETTE = \[([^\]]*)\]/u.exec(source)?.[1] ?? '';
    return Array.from(palette.matchAll(/'(oklch\([^']*\))'/gu), (match) => match[1] ?? '');
}

/** The colours the demo projects write out for their tracks, read from their source like the palette. */
export function demoTrackColors(): string[] {
    return DEMO_TRACK_SOURCES.flatMap((name) => {
        const source = readStylesheet(`src/modules/Project/useCases/demoProjects/${name}.ts`);
        return Array.from(source.matchAll(/color(?::| =) '(oklch\([^']*\))'/gu), (match) => match[1] ?? '');
    });
}

export function readColor(color: string): Rgba {
    const srgb = SRGB.exec(color);
    if (srgb) {
        return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3]), 1];
    }
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`Cannot read the colour ${color}`);
    }
    return parsed;
}

/** The colour as a screen shows it, in the six-digit hex the contrast helpers read. */
export function toHex(color: Rgba): string {
    const pairs = clampRgba(color)
        .slice(0, 3)
        .map((channel) =>
            Math.round(channel * 255)
                .toString(16)
                .padStart(2, '0')
        );
    return `#${pairs.join('')}`;
}

/** What a mixed track mark paints in a theme, and the same mix before its lightness is bounded. */
export function paintedTrackMark(theme: Theme, mark: string): { mixed: string; line: string } {
    const [, colorMix = '', minimum = '', maximum = ''] = TRACK_MARK.exec(mark) ?? [];
    const parts = COLOR_MIX.exec(colorMix);
    if (!parts) {
        throw new Error(`The mark no longer bounds the lightness of its mix: ${mark}`);
    }
    const [, source = '', share = '', ink = ''] = parts;
    const token = TOKEN.exec(source)?.[1];
    const sourceColor = readColor(token === undefined ? source : readThemeToken(theme, token));
    const inkColor = readColor(readThemeToken(theme, ink));
    const mixed = mixOklab(sourceColor, Number(share) / 100, inkColor);

    // CSS bounds the lightness of the mix as it is, and only what is left outside sRGB is clipped on screen.
    const { lightness } = rgbaToOklab(mixed);
    const floored = Math.max(lightness, Number(readThemeToken(theme, minimum)));
    const bounded = Math.min(floored, Number(readThemeToken(theme, maximum)));
    return { mixed: toHex(mixed), line: toHex(scaleLightness(mixed, bounded / lightness)) };
}

const EXTREMES = ['#ffff00', '#000000', '#ffffff', 'oklch(0.75 0.07 190)'];

/** Every colour a track or lane can be asked to draw: the shipped ones, the extremes and the sweep. */
export function everyTrackColor(): string[] {
    return newTrackColors().concat(demoTrackColors(), TRACK_COLOR_PRESETS, EXTREMES, OKLCH_SWEEP);
}

/** What a text on an open automation lane can lie over: the lane, a curve's fill, and an object over that fill. */
export function automationGrounds(
    theme: Theme,
    mark: string
): { line: string; lane: string; fill: string; object: string } {
    const lane = readThemeToken(theme, '--color-automation-lane');
    const { line } = paintedTrackMark(theme, mark);
    const fill = mix(line, lane, Number(readThemeToken(theme, '--automation-fill-alpha')));
    return { line, lane, fill, object: mix(line, fill, 8 / 255) };
}
