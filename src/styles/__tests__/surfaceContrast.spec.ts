import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CONTROL_FACES } from '../testing/controlSurfaces';
import { stylesheetRules } from '../testing/mainStylesheetRules';
import { gradientSurfaceNames, surfaceBackdrops } from '../testing/surfaceBackdrops';
import { contrastRatio, darkDeclarations, lightDeclarations, readThemeToken, THEMES } from '../testing/themeTokens';

const surfaces = ['deep', 'base', 'default', 'plate-top', 'raised', 'overlay', 'dialog'].map(
    (name) => `--surface-${name}`
);
const wells = ['tray', 'well', 'recess', 'panelInset'].map((name) => `--color-bg-${name}`);
const textLevels = ['primary', 'secondary', 'tertiary'].map((name) => `--color-text-${name}`);

// A scrollbar thumb carries no text, the card header's gradient is a one-pixel rule, the lamp line is a
// 10px mark under a label, and a switch's bulb is a 4px dot with no label on it.
// controlContrast.spec measures the lamp and the bulb. The fader's cap carries only its line,
// which the same spec measures, and its marks are 1px rules beside the slot.
const gradientsWithoutText = [
    'daw-scrollbar-thumb',
    'daw-analysis-card-header',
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

describe('text weights', () => {
    const weightTokens = [...darkDeclarations, ...lightDeclarations].filter(([name]) =>
        name.startsWith('--text-weight-')
    );

    it('declares the three weights by on-screen size: 500 small, 400 medium, 300 large', () => {
        expect(weightTokens).toEqual([
            ['--text-weight-small', '500'],
            ['--text-weight-medium', '400'],
            ['--text-weight-large', '300'],
        ]);
    });

    it('removes the Tailwind font-weight utilities, so no class sets a weight', () => {
        // The wildcard is a namespace reset, not a token value, so the parsed declarations never hold it.
        const tokensCss = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');

        expect(tokensCss).toContain('--font-weight-*: initial;');
    });

    it('sets body text from the small weight and lets bold elements inherit', () => {
        expect(declarationsFor('body').get('font-weight')).toBe('var(--text-weight-small)');
        for (const element of ['b', 'strong', 'th', 'optgroup']) {
            expect(declarationsFor(element).get('font-weight'), element).toBe('inherit');
        }
    });
});
