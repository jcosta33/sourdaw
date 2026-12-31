import { describe, expect, it } from 'vitest';

import { HOVER_ROW_CLASS_NAME } from '#/components/daw/rowState';

import { CONTROL_FACES } from '../testing/controlSurfaces';
import { stylesheetRules } from '../testing/mainStylesheetRules';
import { readStylesheet } from '../testing/readStylesheet';
import { gradientSurfaceNames, readColour, surfaceBackdrops } from '../testing/surfaceBackdrops';
import {
    contrastRatio,
    darkDeclarations,
    lightDeclarations,
    mix,
    readThemeToken,
    THEMES,
} from '../testing/themeTokens';

const surfaces = ['deep', 'base', 'default', 'plate-top', 'raised', 'overlay', 'dialog'].map(
    (name) => `--surface-${name}`
);
const wells = ['tray', 'well', 'recess', 'panelInset'].map((name) => `--color-bg-${name}`);
const textLevels = ['primary', 'secondary', 'tertiary'].map((name) => `--color-text-${name}`);

// A scrollbar thumb carries no text, a groove is a 2px divider, the lamp line is a 10px mark under a label,
// and a switch's bulb is a 4px dot with no label on it. controlContrast.spec measures the lamp and the bulb.
// The fader's cap carries only its line, which the same spec measures, and its marks are 1px rules beside
// the slot. A select's chevron is a thin 5x2.5px line drawn over the select's recess floor, not a backdrop for text.
const gradientsWithoutText = [
    'daw-scrollbar-thumb',
    'daw-select-chevron',
    'daw-groove-x',
    'daw-groove-y',
    'daw-lamp-line',
    'daw-bulb',
    'daw-fader-cap',
    'daw-fader-tick',
    'daw-fader-mark',
];
// Control faces carry one known label or pointer, or none: controlContrast.spec measures them with those.
const controlFaces: readonly string[] = CONTROL_FACES.map(({ utility }) => utility);
const textBearingGradientSurfaces = gradientSurfaceNames.filter(
    (name) => !gradientsWithoutText.includes(name) && !controlFaces.includes(name)
);

describe('transparent gradient layers', () => {
    const insetTints = ['--inset-tint-top', '--inset-tint-bottom'];

    it('throws on a transparent token the caller does not name', () => {
        expect(() => surfaceBackdrops('dark', 'daw-inset-surface')).toThrow('is transparent');
    });

    it('reads a transparent token the caller names as adding nothing', () => {
        const panel = readThemeToken('dark', '--color-bg-panelInset');
        expect(surfaceBackdrops('dark', 'daw-inset-surface', insetTints)).toEqual([panel, panel]);
    });
});

describe('gradient surfaces', () => {
    it('reads the shared surfaces that draw a gradient', () => {
        expect(textBearingGradientSurfaces).toEqual(
            expect.arrayContaining([
                'daw-panel-surface',
                'daw-inset-surface',
                'daw-floating-surface',
                'daw-header-band',
                'daw-control-strip',
                'daw-empty-state-surface',
            ])
        );
    });

    // The inset surface's tint is transparent in the dark theme by design; no other surface or theme may be.
    const darkTransparentTokens: Record<string, readonly string[]> = {
        'daw-inset-surface': ['--inset-tint-top', '--inset-tint-bottom'],
    };

    it.each(THEMES.flatMap((theme) => textBearingGradientSurfaces.map((surface) => ({ theme, surface }))))(
        'keeps every text level at 4.5:1 or better on the $theme $surface backdrop',
        ({ theme, surface }) => {
            const transparentTokens = theme === 'dark' ? darkTransparentTokens[surface] : undefined;
            for (const backdrop of surfaceBackdrops(theme, surface, transparentTokens)) {
                for (const text of textLevels) {
                    const ratio = contrastRatio(readThemeToken(theme, text), backdrop);
                    expect(ratio, `${text} on ${backdrop}`).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    );
});

const declarationsFor = (selector: string): ReadonlyMap<string, string> => {
    const rule = stylesheetRules().find(
        (candidate) =>
            candidate.conditional.length === 0 &&
            candidate.selector
                .split(',')
                .map((part) => part.trim())
                .includes(selector)
    );
    if (rule === undefined) {
        throw new Error(`main.css has no unconditional ${selector} rule`);
    }
    return new Map(rule.declarations.map(({ property, value }) => [property, value]));
};

describe.each(THEMES)('%s surface contrast', (theme) => {
    it.each(surfaces)('keeps every text level at 4.5:1 or better on %s', (surface) => {
        for (const text of textLevels) {
            const ratio = contrastRatio(readThemeToken(theme, text), readThemeToken(theme, surface));
            expect(ratio, `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each([...surfaces, ...wells])('keeps the focus colour at 3:1 or better on %s', (surface) => {
        const focus = readThemeToken(theme, '--color-border-focus');
        expect(contrastRatio(focus, readThemeToken(theme, surface))).toBeGreaterThanOrEqual(3);
    });

    it.each(textLevels)('keeps %s at 4.5:1 or better on the hover fill', (text) => {
        const fill = readThemeToken(theme, '--color-accent');
        expect(contrastRatio(readThemeToken(theme, text), fill)).toBeGreaterThanOrEqual(4.5);
    });
});

describe.each(THEMES)('%s rows of a floating list', (theme) => {
    const share = Number(/(?<![\w-])hover:bg-surface-raised\/(\d+)(?![\w-])/u.exec(HOVER_ROW_CLASS_NAME)?.[1]) / 100;

    it.each(
        ['--color-choice-fill', '--color-choice-fill-hover'].flatMap((token) =>
            // The three text levels, and the colour a chosen or hovered name takes.
            [...textLevels, '--color-choice'].map((text) => ({ token, text }))
        )
    )('keeps $text at 4.5:1 or better on a row filled with $token', ({ token, text }) => {
        const fill = readColour(theme, `var(${token})`);
        for (const backdrop of surfaceBackdrops(theme, 'daw-floating-surface')) {
            const filled = mix(fill.hex, backdrop, fill.alpha);
            expect(contrastRatio(readThemeToken(theme, text), filled), filled).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each(textLevels)('keeps %s at 4.5:1 or better on a hovered row', (text) => {
        const raised = readThemeToken(theme, '--surface-raised');
        for (const backdrop of surfaceBackdrops(theme, 'daw-floating-surface')) {
            const hovered = mix(raised, backdrop, share);
            expect(contrastRatio(readThemeToken(theme, text), hovered), hovered).toBeGreaterThanOrEqual(4.5);
        }
    });
});

describe.each(THEMES)('%s device window marks', (theme) => {
    it.each(['gluten', 'fermenter', 'toaster'])('keeps the %s mark at 3:1 or better on its sheet', (device) => {
        const mark = readThemeToken(theme, `--color-device-${device}`);
        for (const backdrop of surfaceBackdrops(theme, 'daw-floating-surface')) {
            expect(contrastRatio(mark, backdrop), `${device} on ${backdrop}`).toBeGreaterThanOrEqual(3);
        }
    });

    it.each(['reflections', 'tail', 'character', 'output'])(
        'keeps the Dutch Oven %s ring colour at 3:1 or better on its sheet',
        (part) => {
            const ring = readThemeToken(theme, `--color-dutch-oven-${part}`);
            for (const backdrop of surfaceBackdrops(theme, 'daw-floating-surface')) {
                expect(contrastRatio(ring, backdrop), `${part} on ${backdrop}`).toBeGreaterThanOrEqual(3);
            }
        }
    );

    it.each(['reflections', 'tail', 'character', 'output'])(
        'keeps the Dutch Oven %s ring colour at 3:1 or better against the knob track',
        (part) => {
            const ring = readThemeToken(theme, `--color-dutch-oven-${part}`);
            const track = readThemeToken(theme, '--color-knob-track');

            expect(contrastRatio(ring, track), `${part} on ${track}`).toBeGreaterThanOrEqual(3);
        }
    );
});

// A dark outline is the only edge some controls have, so it must stay visible on every dark ground a control
// sits on, the lightest raised one and the keys and slots too.
const darkOutlineBackdrops = [
    ...surfaces,
    ...wells,
    '--color-recess-floor',
    '--color-key-bottom',
    '--color-key-hover-bottom',
    '--color-fader-slot',
    '--color-slider-slot',
];

describe('dark outline contrast', () => {
    it.each(darkOutlineBackdrops)('keeps the dark focus outline at 3:1 or better on %s', (surface) => {
        const focus = readThemeToken('dark', '--color-border-focus');
        expect(contrastRatio(focus, readThemeToken('dark', surface))).toBeGreaterThanOrEqual(3);
    });

    it('resolves --color-ring to the focus colour the outline is measured in', () => {
        expect(readThemeToken('dark', '--color-ring')).toBe(readThemeToken('dark', '--color-border-focus'));
    });
});

describe('text weights', () => {
    const weightTokens = [...darkDeclarations, ...lightDeclarations].filter(([name]) => name.startsWith('--weight-'));

    it('declares the three weights by on-screen size: 500 small, 400 medium, 300 large', () => {
        expect(weightTokens).toEqual([
            ['--weight-small', '500'],
            ['--weight-medium', '400'],
            ['--weight-large', '300'],
        ]);
    });

    it('removes the Tailwind font-weight utilities, so no class sets a weight', () => {
        // The wildcard is a namespace reset, not a token value, so the parsed declarations never hold it.
        const tokensCss = readStylesheet('src/styles/tokens.css');

        expect(tokensCss).toContain('--font-weight-*: initial;');
    });

    it('sets body text from the small weight and lets bold elements inherit', () => {
        expect(declarationsFor('body').get('font-weight')).toBe('var(--weight-small)');
        for (const element of ['b', 'strong', 'th', 'optgroup']) {
            expect(declarationsFor(element).get('font-weight'), element).toBe('inherit');
        }
    });
});
