/**
 * A loop cell tints its ground by state. Its small text has to stay readable over every tint it can take.
 */
import { describe, expect, it } from 'vitest';

import { reserveNextTrackColorForCommand } from '#/modules/Arrangement/useCases';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, limitChroma, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

/** What new tracks take: the reservation cycles, so a run this long holds every colour of the cycle. */
const NEW_TRACK_COLORS = new Set(Array.from({ length: 64 }, () => reserveNextTrackColorForCommand()));
/** Those, the ones the menu offers, and every hue and both ends, as a saved or imported project may hold. */
const TRACK_COLORS = [
    ...NEW_TRACK_COLORS,
    ...TRACK_COLOR_PRESETS,
    ...Array.from({ length: 72 }, (_unused, index) => `oklch(0.6 0.15 ${index * 5})`),
    '#ffffff',
    '#000000',
];
/** A colour that cannot be read sets none on its column, and the tint falls back. */
const NO_COLOR = null;

const parse = (color: string): Rgba => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`cannot read the colour ${color}`);
    }
    return parsed;
};

const toHex = (color: Rgba): string =>
    `#${clampRgba(color)
        .slice(0, 3)
        .map((channel) =>
            Math.round(channel * 255)
                .toString(16)
                .padStart(2, '0')
        )
        .join('')}`;

const declared = (selector: string, property: string): string | undefined =>
    stylesheetRules()
        .filter((rule) =>
            rule.selector
                .split(',')
                .map((part) => part.trim())
                .includes(selector)
        )
        .flatMap((rule) => rule.declarations)
        .findLast((declaration) => declaration.property === property)
        ?.value.replaceAll(/\s+/gu, ' ');

/** The named groups of one declaration, or a failure naming it when it is no longer written that way. */
function read(selector: string, property: string, pattern: RegExp): Record<string, string> {
    const groups = pattern.exec(declared(selector, property) ?? '')?.groups;
    if (!groups) {
        throw new Error(`${selector} does not declare ${property} as expected`);
    }
    return groups;
}

const percent = (value: string): number => Number.parseFloat(value) / 100;

type Tint = 'none' | 'record' | 'playing';

const cellSelector = (tint: Tint): string => `.loop-cell[data-tint='${tint}']`;

/** The token a cell's small text is drawn in: what its tint's rule sets, else what every cell has. */
function cellInk(tint: Tint): string {
    const selector = declared(cellSelector(tint), '--loop-cell-ink') === undefined ? '.loop-cell' : cellSelector(tint);
    return read(selector, '--loop-cell-ink', /^var\((?<token>--[\w-]+)\)$/u).token ?? '';
}

const surface = (theme: Theme): string => readThemeToken(theme, '--color-surface-base');

function recordGround(theme: Theme): string {
    const tint = read(
        cellSelector('record'),
        'background-color',
        /^color-mix\( ?in oklab, var\((?<token>--[\w-]+)\) (?<share>\d+%), transparent ?\)$/u
    );
    return mix(readThemeToken(theme, tint.token ?? ''), surface(theme), percent(tint.share ?? ''));
}

function playingGround(theme: Theme, trackColor: string | null): string {
    const shown = read(
        '.loop-station-column',
        '--track-color-shown',
        /^oklch\(from var\(--track-color\) l min\(c, var\((?<limit>--[\w-]+)\)\) h\)$/u
    );
    const cellColor = read(
        cellSelector('playing'),
        '--loop-cell-color',
        /^color-mix\( ?in oklab, var\(--track-color-shown, var\((?<fallback>--[\w-]+)\)\) (?<weight>\d+%), var\((?<base>--[\w-]+)\) ?\)$/u
    );
    const background = read(
        cellSelector('playing'),
        'background-color',
        /^color-mix\( ?in oklab, var\(--loop-cell-color\) var\((?<share>--[\w-]+)\), transparent ?\)$/u
    );

    let track: Rgba;
    if (trackColor === NO_COLOR) {
        track = parse(readThemeToken(theme, cellColor.fallback ?? ''));
    } else {
        track = limitChroma(parse(trackColor), Number.parseFloat(readThemeToken(theme, shown.limit ?? '')));
    }
    const tint = mixOklab(track, percent(cellColor.weight ?? ''), parse(readThemeToken(theme, cellColor.base ?? '')));
    return mix(toHex(tint), surface(theme), percent(readThemeToken(theme, background.share ?? '')));
}

const GROUNDS: Record<Tint, (theme: Theme) => string[]> = {
    none: (theme) => [surface(theme)],
    record: (theme) => [recordGround(theme)],
    playing: (theme) => [...TRACK_COLORS, NO_COLOR].map((color) => playingGround(theme, color)),
};

const TINTS: readonly Tint[] = ['none', 'record', 'playing'];

describe.each(THEMES)('loop cell contrast in the %s theme', (theme) => {
    it.each(TINTS)('keeps the small text and the state word at 4.5:1 or better on the %s ground', (tint) => {
        for (const ink of [cellInk(tint), '--color-text-primary']) {
            const worst = Math.min(
                ...GROUNDS[tint](theme).map((ground) => contrastRatio(readThemeToken(theme, ink), ground))
            );

            expect(worst, ink).toBeGreaterThanOrEqual(4.5);
        }
    });
});
