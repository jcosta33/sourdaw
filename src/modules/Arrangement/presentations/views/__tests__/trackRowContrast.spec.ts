import { describe, expect, it } from 'vitest';

import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { clampRgba, limitChroma, mixOklab, parseCssColor, scaleLightness, type Rgba } from '#/utils/UI/signalInk';

import { stylesheetRules } from '../../../../../styles/testing/mainStylesheetRules';
import { readThemeToken, THEMES, type Theme } from '../../../../../styles/testing/themeTokens';
import { TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';

/** The colours a track can be given from the app: what a new track takes and what the menu offers. */
const OFFERED_COLORS = [...TRACK_COLOR_PALETTE, ...TRACK_COLOR_PRESETS];
/** Every hue, as a saved or imported project may hold. */
const HUE_SWEEP = Array.from({ length: 72 }, (_unused, index) => `oklch(0.6 0.15 ${index * 5})`);
const COLORS = [...OFFERED_COLORS, ...HUE_SWEEP, '#ffffff', '#000000'];

const share = (theme: Theme, name: string): number => Number.parseFloat(readThemeToken(theme, name)) / 100;

const parse = (color: string): Rgba => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`cannot read ${color}`);
    }
    return parsed;
};

const token = (theme: Theme, name: string): Rgba => parse(readThemeToken(theme, name));

const linear = (value: number): number => {
    const size = Math.abs(value);
    return Math.sign(value) * (size <= 0.04045 ? size / 12.92 : ((size + 0.055) / 1.055) ** 2.4);
};

const luminance = (color: Rgba): number => {
    const [red, green, blue] = clampRgba(color);
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
};

const oklab = ([red, green, blue]: Rgba): { l: number; a: number; b: number } => {
    const [r, g, b] = [linear(red), linear(green), linear(blue)];
    const long = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const medium = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const short = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return {
        l: 0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short,
        a: 1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short,
        b: 0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short,
    };
};

/** The `l` that `oklch(from …)` reads. */
const oklabLightness = (color: Rgba): number => oklab(color).l;

/** The background the shipped stylesheet gives one rule. */
const backgroundOf = (selector: string): string => {
    const background = stylesheetRules()
        .find((rule) => rule.selector === selector)
        ?.declarations.find(({ property }) => property === 'background')?.value;
    if (background === undefined) {
        throw new Error(`${selector} has no background`);
    }
    return background.replaceAll(/\s+/gu, ' ');
};

/** The token a row's ground is, at rest and under the pointer. */
const groundToken = (selector: string): string => {
    const name = /^var\((--[\w-]+)\)$/u.exec(backgroundOf(selector))?.[1];
    if (name === undefined) {
        throw new Error(`${selector} is not grounded on one token`);
    }
    return name;
};

const selectorsOf = (list: string): string[] => list.split(',').map((selector) => selector.trim());

/** What the row's own rules set a property to. */
const rowDeclaration = (name: string): string | undefined =>
    stylesheetRules()
        .filter((rule) => selectorsOf(rule.selector).includes('.track-row-ground'))
        .flatMap((rule) => rule.declarations)
        .find(({ property }) => property === name)?.value;

/** The token a custom property carries inside a row: what the row sets it to, else the theme's own. */
const tokenInRow = (name: string): string => {
    const declared = rowDeclaration(name);
    if (declared === undefined) {
        return name;
    }
    const reference = /^var\((--[\w-]+)\)$/u.exec(declared)?.[1];
    if (reference === undefined) {
        throw new Error(`the row does not set ${name} to one token`);
    }
    return reference;
};

/** The colour the strip and the wash mix, as the shipped stylesheet derives it from the track's own. */
const shownColor = (theme: Theme, color: Rgba): Rgba => {
    const derived = rowDeclaration('--track-color-shown');
    const limit = /^oklch\(from var\(--track-color\) l min\(c, var\((--[\w-]+)\)\) h\)$/u.exec(derived ?? '')?.[1];
    if (limit === undefined) {
        throw new Error('the row does not derive its shown colour by limiting the chroma');
    }
    return limitChroma(color, Number.parseFloat(readThemeToken(theme, limit)));
};

/** The tokens the colour strip is mixed and bounded by, as the shipped stylesheet draws it. */
const stripTokens = (): { weight: string; base: string; min: string; max: string } => {
    const strip =
        /oklch\( from color-mix\( in oklab, var\(--track-color-shown, var\(--color-text-tertiary\)\) var\((?<weight>--[\w-]+)\), var\((?<base>--[\w-]+)\) \) clamp\(var\((?<min>--[\w-]+)\), l, var\((?<max>--[\w-]+)\)\) c h \)/u.exec(
            backgroundOf('.track-row-strip')
        )?.groups;
    if (!strip?.weight || !strip.base || !strip.min || !strip.max) {
        throw new Error('the colour strip is not mixed from its colour and four tokens');
    }
    return { weight: strip.weight, base: strip.base, min: strip.min, max: strip.max };
};

/** The mix of the track colour, and the lightness the strip is then held within, from the tokens. */
const stripMix = (theme: Theme, color: Rgba): Rgba =>
    mixOklab(shownColor(theme, color), share(theme, stripTokens().weight), token(theme, stripTokens().base));

const stripLightness = (theme: Theme, color: Rgba): number =>
    Math.min(
        Math.max(oklabLightness(stripMix(theme, color)), Number.parseFloat(readThemeToken(theme, stripTokens().min))),
        Number.parseFloat(readThemeToken(theme, stripTokens().max))
    );

const stripInk = (theme: Theme, color: Rgba): Rgba => {
    const mixed = stripMix(theme, color);
    return scaleLightness(mixed, stripLightness(theme, color) / oklabLightness(mixed));
};

const contrast = (a: Rgba, b: Rgba): number => {
    const [darker = 0, lighter = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (lighter + 0.05) / (darker + 0.05);
};

const selectedBackground = (): string => backgroundOf('.track-row-ground[data-selected]');

/** The tokens the selected row's wash starts from, as the shipped stylesheet draws it. */
const washStartTokens = (): { weight: string; base: string; floor: string } => {
    const start =
        /oklch\( from color-mix\( in oklab, var\(--track-color-shown, var\(--color-text-tertiary\)\) var\((?<weight>--[\w-]+)\), var\((?<base>--[\w-]+)\) \) max\(var\((?<floor>--[\w-]+)\), l\) c h \)/u.exec(
            selectedBackground()
        )?.groups;
    if (!start?.weight || !start.base || !start.floor) {
        throw new Error('the selected track row does not start its wash from its colour and three tokens');
    }
    return { weight: start.weight, base: start.base, floor: start.floor };
};

const washMix = (theme: Theme, color: Rgba): Rgba =>
    mixOklab(shownColor(theme, color), share(theme, washStartTokens().weight), token(theme, washStartTokens().base));

const washLightness = (theme: Theme, color: Rgba): number =>
    Math.max(oklabLightness(washMix(theme, color)), Number.parseFloat(readThemeToken(theme, washStartTokens().floor)));

const washGround = (theme: Theme, color: Rgba): Rgba => {
    const mixed = washMix(theme, color);
    return scaleLightness(mixed, washLightness(theme, color) / oklabLightness(mixed));
};

/** The token the selected row's wash ends in, as the shipped stylesheet draws it. */
const washEndToken = (): string => {
    const end = /var\((--[\w-]+)\) 75%\s*\)$/u.exec(selectedBackground())?.[1];
    if (end === undefined) {
        throw new Error('the selected track row does not end its wash in a colour token');
    }
    return end;
};

/** Every ground a row puts its text and marks on: at rest, under the pointer and across the wash. */
const grounds = (theme: Theme, color: Rgba): Rgba[] => [
    token(theme, groundToken('.track-row-ground')),
    token(theme, groundToken('.track-row-ground:hover')),
    washGround(theme, color),
    token(theme, washEndToken()),
];

const worst = (theme: Theme, ink: (color: Rgba) => Rgba): number =>
    Math.min(
        ...COLORS.flatMap((choice) => {
            const color = parse(choice);
            return grounds(theme, color).map((ground) => contrast(ink(color), ground));
        })
    );

describe('the selected track row', () => {
    it('starts its wash from the track colour mixed by the wash tokens', () => {
        expect(washStartTokens()).toEqual({
            weight: '--track-wash-weight',
            base: '--color-track-wash-base',
            floor: '--track-wash-min-lightness',
        });
    });

    it('grounds a row on the panel at rest and the raised surface under the pointer, and mixes its strip', () => {
        expect([groundToken('.track-row-ground'), groundToken('.track-row-ground:hover')]).toEqual([
            '--color-surface-panel',
            '--color-surface-raised',
        ]);
        expect(stripTokens()).toEqual({
            weight: '--track-strip-weight',
            base: '--color-track-strip-mix',
            min: '--track-strip-min-lightness',
            max: '--track-strip-max-lightness',
        });
    });

    it('fades into the idle row ground on light paper', () => {
        expect(token('light', washEndToken())).toEqual(token('light', '--color-surface-panel'));
    });

    it('fades into the overlay in the dark theme', () => {
        expect(readThemeToken('dark', washEndToken())).toBe('#171615');
    });

    it('gives its keys and its outline the track focus colour', () => {
        expect([rowDeclaration('--color-border-focus'), rowDeclaration('--color-ring')]).toEqual([
            'var(--color-track-focus)',
            'var(--color-track-focus)',
        ]);
    });
});

describe.each(THEMES)('track row contrast in the %s theme', (theme) => {
    it.each(['--color-text-primary', '--color-text-secondary', '--color-text-tertiary'])(
        'keeps %s at 4.5:1 or better on every row ground',
        (ink) => {
            expect(worst(theme, () => token(theme, ink))).toBeGreaterThanOrEqual(4.5);
        }
    );

    it.each(['--color-state-danger', '--color-state-warning', '--color-accent-cyan', '--color-accent-amber'])(
        'keeps the %s status mark at 3:1 or better on every row ground',
        (mark) => {
            expect(worst(theme, () => token(theme, mark))).toBeGreaterThanOrEqual(3);
        }
    );

    it('keeps the colour strip at 3:1 or better on every row ground', () => {
        expect(worst(theme, (color) => stripInk(theme, color))).toBeGreaterThanOrEqual(3);
    });

    it('leaves the wash of every offered colour and every hue at the lightness of its mix', () => {
        for (const choice of [...OFFERED_COLORS, ...HUE_SWEEP]) {
            const color = parse(choice);
            expect(washLightness(theme, color), choice).toBe(oklabLightness(washMix(theme, color)));
        }
    });

    it.each(['--color-border-focus', '--color-ring'])(
        'keeps the focus ring drawn in %s at 3:1 or better on every row ground',
        (name) => {
            expect(worst(theme, () => token(theme, tokenInRow(name)))).toBeGreaterThanOrEqual(3);
        }
    );
});

describe('the chroma a track row shows', () => {
    const bytes = (color: Rgba): number[] => clampRgba(color).map((channel) => Math.round(channel * 255));
    const drawn = (theme: Theme, color: string): number[][] => [
        bytes(stripInk(theme, parse(color))),
        bytes(washGround(theme, parse(color))),
    ];

    it('stops at 0.14 for the strip and the wash on light paper', () => {
        expect(drawn('light', 'oklch(0.62 0.19 28)')).toEqual(drawn('light', 'oklch(0.62 0.14 28)'));
    });

    it('is the stored one in the dark theme', () => {
        const strong = drawn('dark', 'oklch(0.62 0.19 28)');
        const capped = drawn('dark', 'oklch(0.62 0.14 28)');

        expect(strong[0]).not.toEqual(capped[0]);
        expect(strong[1]).not.toEqual(capped[1]);
    });

    it('is limited at 0.14 on light paper', () => {
        expect(readThemeToken('light', '--track-color-max-chroma')).toBe('0.14');
    });

    /** `oklch(from var(--track-color) …)` as the row's rules declare it last, worked out for one colour. */
    const declaredColor = (theme: Theme, [l, c, h]: [number, number, number]): Rgba => {
        const declared = stylesheetRules()
            .filter((rule) => selectorsOf(rule.selector).includes('.track-row-ground'))
            .flatMap((rule) => rule.declarations)
            .findLast(({ property }) => property === '--track-color-shown')?.value;
        const channels = /^oklch\(from var\(--track-color\) (?<l>l) (?<c>.+) (?<h>h)\)$/u.exec(declared ?? '')?.groups;
        const limit = /^min\(c, var\((?<token>--[\w-]+)\)\)$/u.exec(channels?.c ?? '')?.groups?.token;
        if (!limit) {
            throw new Error(`cannot work out ${String(declared)}`);
        }
        return parse(`oklch(${l} ${Math.min(c, Number.parseFloat(readThemeToken(theme, limit)))} ${h})`);
    };

    it.each(THEMES)('leaves a colour within the limit as it is in the %s theme', (theme) => {
        expect(declaredColor(theme, [0.61, 0.12, 65])).toEqual(parse('oklch(0.61 0.12 65)'));
    });
});

describe('the track colour strip in the light theme', () => {
    it('leaves the strip of every offered colour and every hue at the lightness of its mix', () => {
        for (const choice of [...OFFERED_COLORS, ...HUE_SWEEP]) {
            const color = parse(choice);
            expect(stripLightness('light', color), choice).toBe(oklabLightness(stripMix('light', color)));
        }
    });
});

describe('the track colour strip in the dark theme', () => {
    /** The strip as the drawing mixes it, before the floor. */
    const plainMix = (color: string): Rgba => mixOklab(parse(color), 0.85, parse('#131211'));
    const floor = (): number => Number.parseFloat(readThemeToken('dark', stripTokens().min));
    /** Light enough that every hue stays above the floor. */
    const brightSweep = Array.from({ length: 72 }, (_unused, index) => `oklch(0.7 0.15 ${index * 5})`);

    /** The strip a choice is drawn with, and the one expected at `lightness` with the hue and chroma of `mix`. */
    const stripAgainst = (choice: string, mix: Rgba, lightness: number) => {
        const { a, b } = oklab(mix);
        return {
            strip: oklab(stripInk('dark', parse(choice))),
            expected: { l: expect.closeTo(lightness, 6), a: expect.closeTo(a, 6), b: expect.closeTo(b, 6) },
        };
    };

    it('gives every strip the higher of the floor and its mix, keeping the hue and chroma of the mix', () => {
        for (const choice of [...OFFERED_COLORS, ...brightSweep]) {
            const mix = stripMix('dark', parse(choice));
            const { strip, expected } = stripAgainst(choice, mix, Math.max(floor(), oklabLightness(mix)));
            expect(strip, choice).toMatchObject(expected);
        }
    });

    it('leaves a strip above the floor at its mix', () => {
        for (const choice of brightSweep) {
            expect(oklabLightness(stripMix('dark', parse(choice))), choice).toBeGreaterThan(floor());
        }
        const { strip, expected } = stripAgainst('#d98a45', plainMix('#d98a45'), oklabLightness(plainMix('#d98a45')));
        expect(strip, '#d98a45').toMatchObject(expected);
    });

    it('lifts a saturated colour just under the floor to it', () => {
        const color = 'oklch(0.56 0.17 350)';
        expect(oklabLightness(plainMix(color))).toBeLessThan(0.545);
        const { strip, expected } = stripAgainst(color, plainMix(color), 0.545);
        expect(strip, color).toMatchObject(expected);
    });
});
