/**
 * A loop cell tints its ground by state. Its small text has to stay readable over every tint it can take,
 * and the sound drawn on its disc has to stay visible in every track colour.
 */
import { describe, expect, it } from 'vitest';

import { reserveNextTrackColorForCommand } from '#/modules/Arrangement/useCases';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import {
    clampRgba,
    limitChroma,
    mixOklab,
    parseCssColor,
    scaleLightness,
    separationOklab,
    type Rgba,
} from '#/utils/UI/signalInk';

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

/** The track colour held to the column's chroma limit, or the fallback where a track has none. */
function shownTrackColor(theme: Theme, trackColor: string | null, fallbackToken: string, limitToken: string): Rgba {
    if (trackColor === NO_COLOR) {
        return parse(readThemeToken(theme, fallbackToken));
    }
    return limitChroma(parse(trackColor), Number.parseFloat(readThemeToken(theme, limitToken)));
}

/** `--loop-cell-color`: the track colour as a cell draws with it. */
function cellColor(theme: Theme, trackColor: string | null): Rgba {
    const shown = read(
        '.loop-station-column',
        '--track-color-shown',
        /^oklch\(from var\(--track-color\) l min\(c, var\((?<limit>--[\w-]+)\)\) h\)$/u
    );
    const written = read(
        '.loop-cell',
        '--loop-cell-color',
        /^color-mix\( ?in oklab, var\(--track-color-shown, var\((?<fallback>--[\w-]+)\)\) (?<weight>\d+%), var\((?<base>--[\w-]+)\) ?\)$/u
    );

    const track = shownTrackColor(theme, trackColor, written.fallback ?? '', shown.limit ?? '');
    return mixOklab(track, percent(written.weight ?? ''), parse(readThemeToken(theme, written.base ?? '')));
}

function playingGround(theme: Theme, trackColor: string | null): string {
    const background = read(
        cellSelector('playing'),
        'background-color',
        /^color-mix\( ?in oklab, var\(--loop-cell-color\) var\((?<share>--[\w-]+)\), transparent ?\)$/u
    );
    const tint = cellColor(theme, trackColor);
    return mix(toHex(tint), surface(theme), percent(readThemeToken(theme, background.share ?? '')));
}

const BLACK: Rgba = [0, 0, 0, 1];

/** The `l` that `oklch(from …)` reads: how far the colour's own grey stands from black. */
const oklabLightness = (color: Rgba): number => separationOklab(limitChroma(color, 0), BLACK) / 100;

type Sound = 'playing' | 'stopped';

const SOUND_SELECTORS: Record<Sound, string> = {
    playing: ".loop-sound[data-sound='playing']",
    stopped: '.loop-sound',
};

/** `--loop-sound-mix`: a playing sound takes the cell's mark as it is, a stopped one mixes it toward a base. */
function soundMix(theme: Theme, sound: Sound, trackColor: string | null): Rgba {
    const mark = cellColor(theme, trackColor);
    if (sound === 'playing') {
        read(SOUND_SELECTORS.playing, '--loop-sound-mix', /^var\((?<mark>--loop-cell-color)\)$/u);
        return mark;
    }
    const written = read(
        SOUND_SELECTORS.stopped,
        '--loop-sound-mix',
        /^color-mix\( ?in oklab, var\(--loop-cell-color\) var\((?<share>--[\w-]+)\), var\((?<base>--[\w-]+)\) ?\)$/u
    );
    const share = percent(readThemeToken(theme, written.share ?? ''));
    return mixOklab(mark, share, parse(readThemeToken(theme, written.base ?? '')));
}

/** The sound's stroke as the stylesheet writes it: its mix, then held within that look's lightness bounds. */
function soundColor(theme: Theme, sound: Sound, trackColor: string | null): Rgba {
    read(
        '.loop-sound',
        'stroke',
        /^oklch\( ?from var\((?<mix>--loop-sound-mix)\) clamp\(var\(--loop-sound-min\), l, var\(--loop-sound-max\)\) c h ?\)$/u
    );
    const bound = (property: string): number => {
        const written = read(SOUND_SELECTORS[sound], property, /^var\((?<token>--[\w-]+)\)$/u);
        return Number(readThemeToken(theme, written.token ?? ''));
    };

    const mixed = soundMix(theme, sound, trackColor);
    const lightness = oklabLightness(mixed);
    const held = Math.min(Math.max(lightness, bound('--loop-sound-min')), bound('--loop-sound-max'));
    return scaleLightness(mixed, held / lightness);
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

describe.each(THEMES)('loop sound contrast in the %s theme', (theme) => {
    it.each(['playing', 'stopped'] as const)(
        'keeps the %s sound at 3:1 or better on the disc’s floor for every track colour',
        (sound) => {
            const floor = readThemeToken(theme, '--color-recess-floor');

            const worst = Math.min(
                ...[...TRACK_COLORS, NO_COLOR].map((color) =>
                    contrastRatio(toHex(soundColor(theme, sound, color)), floor)
                )
            );

            expect(worst).toBeGreaterThanOrEqual(3);
        }
    );

    it('keeps the playing sound at 3:1 or better on its own cell’s tint for every track colour', () => {
        const worst = Math.min(
            ...[...TRACK_COLORS, NO_COLOR].map((color) =>
                contrastRatio(toHex(soundColor(theme, 'playing', color)), playingGround(theme, color))
            )
        );

        expect(worst).toBeGreaterThanOrEqual(3);
    });
});

const lightFloorContrast = (sound: Sound, trackColor: string | null): number =>
    contrastRatio(toHex(soundColor('light', sound, trackColor)), readThemeToken('light', '--color-recess-floor'));

describe('loop sound strength in the light theme', () => {
    it('keeps the playing sound of every new track colour within 6:1 of the disc’s floor, so its hue shows', () => {
        const strongest = Math.max(...Array.from(NEW_TRACK_COLORS, (color) => lightFloorContrast('playing', color)));

        expect(strongest).toBeLessThanOrEqual(6);
    });

    it('draws the playing sound clearly stronger than the stopped one for every track colour', () => {
        const weakest = Math.min(
            ...[...TRACK_COLORS, NO_COLOR].map(
                (color) => lightFloorContrast('playing', color) / lightFloorContrast('stopped', color)
            )
        );

        expect(weakest).toBeGreaterThanOrEqual(1.3);
    });
});
