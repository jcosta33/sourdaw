import { createElement } from 'react';

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Button } from '#/components/ui/button';

import { gradientSurfaces, keyLightToken, litKeySurface, shortfalls, textColorToken } from '../testing/controlSurfaces';
import { contrastRatio, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

const KEY_VARIANTS = ['default', 'secondary', 'surface', 'transport', 'danger', 'destructive'] as const;
const FLAT_VARIANTS = ['outline', 'ghost'] as const;
const CHIP_TONES = [
    'neutral',
    'amber',
    'cyan',
    'peach',
    'lavender',
    'mint',
    'steel',
    'danger',
    'rose',
    'indigo',
    'sage',
    'copper',
] as const;

/** The colour the element's label takes under a variant prefix, falling back to its unprefixed one. */
function labelColorToken(theme: Theme, element: Element, prefix = ''): string {
    for (const wanted of [prefix, '']) {
        for (const className of element.classList) {
            if (!className.startsWith(wanted)) {
                continue;
            }
            const token = textColorToken(theme, className.slice(wanted.length));
            if (token !== undefined) {
                return token;
            }
        }
    }
    throw new Error(`No label colour among: ${element.className}`);
}

describe('contrastRatio', () => {
    it.each([
        ['#000000', '#ffffff', 21],
        ['#ffffff', '#000000', 21],
        ['#808080', '#808080', 1],
    ])('measures %s against %s as %s:1', (first, second, ratio) => {
        expect(contrastRatio(first, second)).toBeCloseTo(ratio, 10);
    });
});

describe.each(THEMES)('control contrast in %s', (theme) => {
    it.each(KEY_VARIANTS)(
        'keeps the %s Button label at 4.5:1 or better at rest, under the pointer and on',
        (variant) => {
            render(createElement(Button, { variant }, variant));
            const button = screen.getByRole('button', { name: variant });
            expect(button).toHaveClass('daw-key', 'aria-pressed:daw-key-on');

            expect([
                ...shortfalls(theme, labelColorToken(theme, button), gradientSurfaces(theme, 'daw-key'), 4.5),
                ...shortfalls(
                    theme,
                    labelColorToken(theme, button, 'hover:'),
                    gradientSurfaces(theme, 'daw-key-hover'),
                    4.5
                ),
                ...shortfalls(
                    theme,
                    labelColorToken(theme, button, 'aria-pressed:'),
                    [litKeySurface(theme, keyLightToken(button))],
                    4.5
                ),
            ]).toEqual([]);
        }
    );

    it.each(FLAT_VARIANTS)('keeps the %s Button label at 4.5:1 or better under the pointer and on', (variant) => {
        render(createElement(Button, { variant }, variant));
        const button = screen.getByRole('button', { name: variant });
        expect(button).toHaveClass('hover:bg-accent', 'aria-pressed:daw-key-on');
        const hovered = { name: 'hover --color-accent', color: readThemeToken(theme, '--color-accent') };

        expect([
            ...shortfalls(theme, labelColorToken(theme, button, 'hover:'), [hovered], 4.5),
            ...shortfalls(
                theme,
                labelColorToken(theme, button, 'aria-pressed:'),
                [litKeySurface(theme, keyLightToken(button))],
                4.5
            ),
        ]).toEqual([]);
    });

    it.each(CHIP_TONES)('keeps the %s chip label at 4.5:1 or better on its key', (tone) => {
        render(createElement(DawPluginChip, { active: true, tone }, tone));
        const chip = screen.getByRole('button', { name: tone });
        expect(chip).toHaveClass('daw-key-on');
        const surfaces = [...gradientSurfaces(theme, 'daw-key'), litKeySurface(theme, keyLightToken(chip))];

        expect(shortfalls(theme, labelColorToken(theme, chip), surfaces, 4.5)).toEqual([]);
    });

    it('keeps the brass label of the primary Button at 4.5:1 or better on every stop', () => {
        render(createElement(Button, { variant: 'primary' }, 'primary'));
        const button = screen.getByRole('button', { name: 'primary' });
        expect(button).toHaveClass('daw-brass', 'active:daw-brass-pressed');
        const surfaces = [...gradientSurfaces(theme, 'daw-brass'), ...gradientSurfaces(theme, 'daw-brass-pressed')];

        expect(surfaces).toHaveLength(4);
        expect(shortfalls(theme, labelColorToken(theme, button), surfaces, 4.5)).toEqual([]);
    });

    it('keeps the cap pointer at 3:1 or better against every shade of the cap', () => {
        const surfaces = gradientSurfaces(theme, 'daw-cap');

        expect(surfaces).toHaveLength(3);
        expect(shortfalls(theme, '--color-cap-pointer', surfaces, 3)).toEqual([]);
    });
});
