import { describe, expect, it } from 'vitest';

import { PAD_COLORS } from '#/utils/UI/padColors';

import { stylesheetRules } from '../testing/mainStylesheetRules';
import { readColour } from '../testing/surfaceBackdrops';
import { contrastRatio, mix, readThemeToken, THEMES, withLightnessAndChroma, type Theme } from '../testing/themeTokens';

// The least a velocity drag writes, through to a full hit.
const STRENGTHS = [0.05, 0.15, 0.25, 0.35, 0.4, 0.43, 0.46, 0.55, 0.65, 0.75, 0.85, 0.95, 1];

const EMPTY = '.toaster-step';
const CHOSEN = '[data-chosen] .toaster-step';
const HIT = ".toaster-step[aria-checked='true']";
const PLAYING_HIT = ".toaster-step[aria-checked='true'][data-current]";

/** A declaration of the rule outside any query, with its line breaks folded to single spaces. */
function declared(selector: string, property: string): string {
    const rule = stylesheetRules().find(
        (candidate) => candidate.selector === selector && candidate.conditional.length === 0
    );
    const value = rule?.declarations.find((declaration) => declaration.property === property)?.value;
    if (value === undefined) {
        throw new Error(`main.css declares no ${property} on ${selector}`);
    }
    return value.replaceAll(/\s+/gu, ' ').replaceAll('( ', '(').replaceAll(' )', ')');
}

/**
 * The background the cascade gives a step of a chosen or other row, on or off, with the pointer over it: the
 * winner among the rules outside any query, by specificity and then by order. jsdom hovers nothing, so a
 * `:hover` rule is matched without its pseudo-class.
 */
function hoveredBackground(chosen: boolean, checked: boolean): string {
    const row = document.createElement('div');
    if (chosen) {
        row.setAttribute('data-chosen', '');
    }
    const step = row.appendChild(document.createElement('div'));
    step.className = 'toaster-step';
    step.setAttribute('aria-checked', String(checked));
    const specificity = (selector: string) => selector.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/gu)?.length ?? 0;
    const winner = stylesheetRules()
        .filter(
            ({ selector, conditional, declarations }) =>
                conditional.length === 0 &&
                selector.includes('.toaster-step') &&
                declarations.some(({ property }) => property === 'background') &&
                step.matches(selector.replaceAll(':hover', ''))
        )
        // A stable sort, so of two rules as specific the later one stays last.
        .sort((first, second) => specificity(first.selector) - specificity(second.selector))
        .at(-1);
    if (!winner) {
        throw new Error('main.css paints no such step');
    }
    return declared(winner.selector, 'background');
}

/** A token's colour, or the sRGB mix of two tokens, in the theme. */
function paintedColour(theme: Theme, value: string): string {
    const mixed = /^color-mix\(in srgb, var\((--[\w-]+)\), var\((--[\w-]+)\) (\d+)%\)$/u.exec(value);
    if (mixed) {
        const [, under = '', over = '', share] = mixed;
        return mix(readThemeToken(theme, over), readThemeToken(theme, under), Number(share) / 100);
    }
    const token = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
    if (token === undefined) {
        throw new Error(`Cannot read ${value} as a colour`);
    }
    return readThemeToken(theme, token);
}

/** The colour token a rule's one `var()` names, in the theme. */
function tokenColour(theme: Theme, selector: string, property: string): string {
    const token = /^var\((--[\w-]+)\)$/u.exec(declared(selector, property))?.[1];
    if (token === undefined) {
        throw new Error(`${selector} does not take its ${property} from one token`);
    }
    return readThemeToken(theme, token);
}

/** The value with every `var()` in it, nested ones too, replaced by the theme's token. */
function resolved(theme: Theme, value: string): string {
    const filled = value.replaceAll(/var\((--[\w-]+)\)/gu, (_, name: string) =>
        resolved(theme, readThemeToken(theme, name))
    );
    if (filled.includes('var(')) {
        throw new Error(`Cannot resolve ${filled}`);
    }
    return filled;
}

function number(theme: Theme, token: string): number {
    return Number(readThemeToken(theme, token));
}

/** What a hit declares of the values the formulas below stand for. */
function hitDeclarations(): Record<string, string> {
    const properties = [
        '--pad-step-top',
        '--pad-step-bottom',
        '--pad-step-hit-chroma',
        'background',
        '--pad-step-light-ink',
        'color',
    ];
    return Object.fromEntries(properties.map((property) => [property, declared(HIT, property)]));
}

function lightness(theme: Theme, end: 'top' | 'bottom', strength: number): number {
    return number(theme, `--pad-step-${end}-l`) + number(theme, `--pad-step-${end}-l-rise`) * strength;
}

function fill(theme: Theme, pad: string, end: 'top' | 'bottom', strength: number): string {
    const chroma = number(theme, '--pad-step-chroma') + number(theme, '--pad-step-chroma-rise') * strength;
    return withLightnessAndChroma(pad, lightness(theme, end, strength), chroma);
}

function markInk(theme: Theme, strength: number): string {
    const middle = (lightness(theme, 'top', strength) + lightness(theme, 'bottom', strength)) / 2;
    const lightShare = Math.min(1, Math.max(0, (number(theme, '--pad-step-ink-flip') - middle) * 1000));
    return mix(
        readThemeToken(theme, '--color-pad-step-ink-light'),
        readThemeToken(theme, '--color-pad-step-ink-dark'),
        lightShare
    );
}

/** How light a colour looks, near enough to compare the sizes of steps. */
function perceivedLightness(colour: string): number {
    return Math.cbrt(contrastRatio(colour, '#000000') * 0.05 - 0.05);
}

describe.each(THEMES)('%s Toaster pattern steps', (theme) => {
    // The formulas above stand for these declarations, so a changed rule fails here first.
    it('draws every hit from the tokens these cases read', () => {
        expect(hitDeclarations()).toEqual({
            '--pad-step-top': 'calc(var(--pad-step-top-l) + var(--pad-step-top-l-rise) * var(--pad-step-strength))',
            '--pad-step-bottom':
                'calc(var(--pad-step-bottom-l) + var(--pad-step-bottom-l-rise) * var(--pad-step-strength))',
            '--pad-step-hit-chroma':
                'calc(var(--pad-step-chroma) + var(--pad-step-chroma-rise) * var(--pad-step-strength))',
            background:
                'linear-gradient(180deg, var(--color-pad-step-hit-line) 0 1px, transparent 1px), ' +
                'linear-gradient(180deg, ' +
                'oklch(from var(--pad) var(--pad-step-top) var(--pad-step-hit-chroma) h), ' +
                'oklch(from var(--pad) var(--pad-step-bottom) var(--pad-step-hit-chroma) h))',
            '--pad-step-light-ink':
                'clamp(0, (var(--pad-step-ink-flip) - (var(--pad-step-top) + var(--pad-step-bottom)) / 2) * 1000, 1)',
            color:
                'color-mix(in srgb, var(--color-pad-step-ink-light) calc(var(--pad-step-light-ink) * 100%), ' +
                'var(--color-pad-step-ink-dark))',
        });
    });

    it.each([
        ['an empty step', EMPTY],
        ["an empty step of the chosen pad's row", CHOSEN],
    ])('tells the upper edge of the weakest hit of every pad from %s at 3:1 or better', (_name, selector) => {
        const empty = tokenColour(theme, selector, 'background');
        const ratios = PAD_COLORS.map((pad) => contrastRatio(fill(theme, pad, 'top', 0.05), empty));

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
    });

    it("shows the pointer on an empty step of the chosen pad's row about as strongly as on other rows", () => {
        const strength = (rest: string, chosen: boolean) =>
            contrastRatio(
                paintedColour(theme, declared(rest, 'background')),
                paintedColour(theme, hoveredBackground(chosen, false))
            );

        expect(Math.abs(strength(CHOSEN, true) - strength(EMPTY, false))).toBeLessThanOrEqual(0.02);
    });

    it('takes every pad further from the empty step, by even amounts, as the velocity rises', () => {
        const empty = tokenColour(theme, EMPTY, 'background');
        const fifths = [0.05, 0.24, 0.43, 0.62, 0.81, 1];

        for (const pad of PAD_COLORS) {
            const colours = fifths.map((strength) => fill(theme, pad, 'top', strength));
            const ratios = colours.map((colour) => contrastRatio(colour, empty));
            const steps = colours
                .slice(1)
                .map((colour, i) => Math.abs(perceivedLightness(colour) - perceivedLightness(colours[i] ?? colour)));

            expect(ratios, pad).toEqual([...ratios].sort((a, b) => a - b));
            expect(Math.min(...steps), pad).toBeGreaterThan(Math.max(...steps) / 2);
        }
    });

    it('keeps the marks at 3:1 or better on every fill, at every velocity', () => {
        const ratios = PAD_COLORS.flatMap((pad) =>
            STRENGTHS.flatMap((strength) =>
                (['top', 'bottom'] as const).map((end) =>
                    contrastRatio(markInk(theme, strength), fill(theme, pad, end, strength))
                )
            )
        );

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
    });

    it('keeps the marks at 3:1 or better on the playing step', () => {
        const ink = tokenColour(theme, PLAYING_HIT, 'color');

        expect(declared(PLAYING_HIT, 'background')).toBe(
            'linear-gradient(180deg, var(--color-pad-step-now-top), var(--color-pad-step-now-bottom))'
        );
        for (const token of ['--color-pad-step-now-top', '--color-pad-step-now-bottom']) {
            expect(contrastRatio(ink, readThemeToken(theme, token)), token).toBeGreaterThanOrEqual(3);
        }
    });

    it.each([
        ['a hit', HIT],
        ['the playing step', PLAYING_HIT],
        ['the empty playing step', '.toaster-step[data-current]'],
    ])('spreads no light outside %s', (_name, selector) => {
        const properties = stylesheetRules()
            .filter((rule) => rule.selector === selector)
            .flatMap((rule) => rule.declarations.map(({ property }) => property));
        expect(properties).not.toContain('filter');

        const layers = resolved(theme, declared(selector, 'box-shadow'))
            // Without the colours, whose own commas and numbers are no lengths.
            .replaceAll(/rgba?\([^)]*\)|#[\da-f]+/giu, '')
            .split(',')
            .map((layer) => layer.trim().split(/\s+/u))
            .filter((layer) => !layer.includes('inset'));

        for (const layer of layers) {
            // A word that is no plain length would shift the places the blur and spread are read from.
            for (const word of layer) {
                expect(word).toMatch(/^-?[\d.]+(px)?$/u);
            }
            const [, , blur = '0', spread = '0'] = layer;
            expect([Number.parseFloat(blur), Number.parseFloat(spread)]).toEqual([0, 0]);
        }
    });

    it("keeps a focused step's ring at 3:1 or better on every empty step and on the gap inside a hit", () => {
        const ring = readThemeToken(theme, '--color-ring');
        expect(declared(`${HIT}:focus-visible`, 'box-shadow')).toBe('inset 0 0 0 2px var(--color-pad-step-focus-gap)');

        const grounds = [
            tokenColour(theme, EMPTY, 'background'),
            tokenColour(theme, CHOSEN, 'background'),
            paintedColour(theme, hoveredBackground(false, false)),
            paintedColour(theme, hoveredBackground(true, false)),
            readThemeToken(theme, '--color-pad-step-focus-gap'),
        ];
        for (const ground of grounds) {
            expect(contrastRatio(ring, ground), ground).toBeGreaterThanOrEqual(3);
        }
    });

    it("keeps a focused row name's ring at 3:1 or better on the well, under the chosen fill or not", () => {
        const ring = readThemeToken(theme, '--color-ring');
        const well = readThemeToken(theme, '--color-screen');
        const { hex, alpha } = readColour(theme, 'var(--color-choice-fill)');

        for (const ground of [well, mix(hex, well, alpha)]) {
            expect(contrastRatio(ring, ground), ground).toBeGreaterThanOrEqual(3);
        }
    });

    it('tells the upper edge of the weakest hit of every pad from the well round it at 3:1 or better', () => {
        const well = readThemeToken(theme, '--color-screen');
        const ratios = PAD_COLORS.map((pad) => contrastRatio(fill(theme, pad, 'top', 0.05), well));

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
    });

    it.each(['--color-text-tertiary', '--color-text-primary', '--color-screen-lit'])(
        'reads the row names and ruler numbers in %s at 4.5:1 or better on the well',
        (token) => {
            const well = readThemeToken(theme, '--color-screen');

            expect(contrastRatio(readThemeToken(theme, token), well)).toBeGreaterThanOrEqual(4.5);
        }
    );

    it("reads the chosen row's name at 4.5:1 or better on its fill over the well", () => {
        const well = readThemeToken(theme, '--color-screen');
        const { hex, alpha } = readColour(theme, 'var(--color-choice-fill)');
        const name = readThemeToken(theme, '--color-choice');

        expect(contrastRatio(name, mix(hex, well, alpha))).toBeGreaterThanOrEqual(4.5);
    });
});

describe('a dark Toaster pattern step on the well', () => {
    it('stands off it at least as far as the drawn empty step stands off the drawn ground', () => {
        const drawn = contrastRatio('#100e0d', '#040303');
        const well = readThemeToken('dark', '--color-screen');

        for (const selector of [EMPTY, CHOSEN]) {
            const empty = tokenColour('dark', selector, 'background');
            expect(contrastRatio(empty, well), selector).toBeGreaterThanOrEqual(drawn);
        }
    });
});

describe('a Toaster pattern step', () => {
    it.each([
        ["the chosen pad's row", true],
        ['another row', false],
    ])('keeps the fill of a hit under the pointer, in %s', (_row, chosen) => {
        expect(hoveredBackground(chosen, true)).toBe(declared(HIT, 'background'));
    });

    it('declares no transition or animation in any state', () => {
        const rules = stylesheetRules().filter(({ selector }) => /\.toaster-(?:step|row-name)\b/u.test(selector));
        const moving = rules.flatMap(({ selector, declarations }) =>
            declarations
                .filter(({ property }) => /^(?:transition|animation)/u.test(property))
                .map(({ property }) => `${selector} ${property}`)
        );

        expect(rules.length).toBeGreaterThan(0);
        expect(moving).toEqual([]);
    });
});
