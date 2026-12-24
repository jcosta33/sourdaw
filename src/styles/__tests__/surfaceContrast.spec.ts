import { describe, expect, it } from 'vitest';

import { HOVER_ROW_CLASS_NAME } from '#/components/daw/rowState';

import { CONTROL_FACES } from '../testing/controlSurfaces';
import { stylesheetRules } from '../testing/mainStylesheetRules';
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

// A scrollbar thumb carries no text, the card header's gradient is a one-pixel rule and a groove is a
// 2px divider, the lamp line is a 10px mark under a label, and a switch's bulb is a 4px dot.
// controlContrast.spec measures the lamp and the bulb. The fader's cap carries only its line,
// which the same spec measures, and its marks are 1px rules beside the slot.
const gradientsWithoutText = [
    'daw-scrollbar-thumb',
    'daw-analysis-card-header',
    'daw-groove-x',
    'daw-groove-y',
    'daw-lamp-line',
    'daw-bulb',
    'daw-fader-cap',
    'daw-fader-tick',
    'daw-fader-mark',
];
// Control faces carry one known label or pointer, or none: controlContrast.spec measures them with those.
const controlFaces = CONTROL_FACES.map(({ utility }) => utility);
const textBearingGradientSurfaces = gradientSurfaceNames.filter(
    (name) => !gradientsWithoutText.includes(name) && !controlFaces.includes(name)
);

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

    it.each(THEMES.flatMap((theme) => textBearingGradientSurfaces.map((surface) => ({ theme, surface }))))(
        'keeps every text level at 4.5:1 or better on the $theme $surface backdrop',
        ({ theme, surface }) => {
            for (const backdrop of surfaceBackdrops(theme, surface)) {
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
});

describe('text weights', () => {
    const weightTokens = [...darkDeclarations, ...lightDeclarations].filter(([name]) =>
        name.startsWith('--font-weight-')
    );

    it('overrides every heavier Tailwind weight', () => {
        expect(weightTokens.map(([name]) => name)).toEqual(
            ['normal', 'medium', 'semibold', 'bold', 'extrabold', 'black'].map((name) => `--font-weight-${name}`)
        );
    });

    it('declares no weight above 500', () => {
        for (const [name, value] of weightTokens) {
            expect(Number(value), name).toBeLessThanOrEqual(500);
        }
    });

    it('sets body text and bold elements from the weight tokens', () => {
        expect(declarationsFor('body').get('font-weight')).toBe('var(--font-weight-normal)');
        for (const element of ['b', 'strong']) {
            expect(declarationsFor(element).get('font-weight'), element).toBe('var(--font-weight-semibold)');
        }
    });
});
