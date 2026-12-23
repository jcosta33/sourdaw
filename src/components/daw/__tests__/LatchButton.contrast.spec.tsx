import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
    gradientSurfaces,
    litKeySurface,
    shortfalls,
    textColor,
    tokenColor,
    type Painted,
} from '#/styles/testing/controlSurfaces';
import { colorDistance, contrastRatio, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { LatchButton } from '../LatchButton';

const KEY_VARIANTS = ['lit', 'solo', 'mute', 'record', 'play'] as const;

function labelColor(theme: Theme, button: HTMLElement): Painted {
    const label = button.querySelector('span');
    if (label === null) {
        throw new Error('LatchButton has no rendered text wrapper');
    }
    for (const className of label.classList) {
        const painted = textColor(theme, className, button);
        if (painted !== undefined) {
            return painted;
        }
    }
    throw new Error(`LatchButton label has no colour class: ${label.className}`);
}

/** The element's classes that paint a background, under any variant: a `bg-*`, a surface or an arbitrary one. */
function backgroundClasses(element: Element): string[] {
    return Array.from(element.classList).filter((name) => /(?:^|:)!?(?:bg-|daw-|\[background)/u.test(name));
}

describe('contrast measure', () => {
    it('uses WCAG relative luminance contrast ratios', () => {
        expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 10);
        expect(contrastRatio('#202020', '#202020')).toBe(1);
    });
});

describe.each(THEMES)('LatchButton contrast in %s', (theme) => {
    it.each(KEY_VARIANTS)('keeps the %s label at 4.5:1 or better on every surface of its key', (variant) => {
        render(
            <LatchButton active variant={variant}>
                {variant}
            </LatchButton>
        );
        const button = screen.getByRole('button', { name: variant });
        // The surfaces below are read from the key utility, so nothing else may paint behind the label.
        expect(backgroundClasses(button)).toEqual(['daw-key-on']);
        expect(Array.from(button.querySelectorAll('*')).flatMap(backgroundClasses)).toEqual([]);
        for (const element of [button, ...button.querySelectorAll('*')]) {
            expect(element.getAttribute('style') ?? '').not.toContain('background');
        }
        const surfaces = [
            tokenColor(theme, '--color-key-pressed'),
            ...gradientSurfaces(theme, 'daw-key'),
            litKeySurface(theme, button),
        ];

        expect(shortfalls(theme, labelColor(theme, button), surfaces, 4.5)).toEqual([]);
    });

    it('keeps the painted labels of lit latches at least 8 apart, as signalColors.spec keeps their source colours', () => {
        const painted = KEY_VARIANTS.map((variant) => {
            const { unmount } = render(
                <LatchButton active variant={variant}>
                    {variant}
                </LatchButton>
            );
            const { color } = labelColor(theme, screen.getByRole('button', { name: variant }));
            unmount();
            return { variant, color };
        });

        const tooClose = painted.flatMap((first, index) =>
            painted
                .slice(index + 1)
                .map((second) => ({
                    pair: `${first.variant}/${second.variant}`,
                    distance: colorDistance(first.color, second.color),
                }))
                .filter(({ distance }) => distance < 8)
        );

        expect(painted).toHaveLength(5);
        expect(tooClose).toEqual([]);
    });

    it('keeps the label of a key at rest at 4.5:1 or better', () => {
        render(<LatchButton>Rest</LatchButton>);
        const button = screen.getByRole('button', { name: 'Rest' });
        const surfaces = [...gradientSurfaces(theme, 'daw-key'), ...gradientSurfaces(theme, 'daw-key-hover')];

        expect(shortfalls(theme, labelColor(theme, button), surfaces, 4.5)).toEqual([]);
    });

    it.each([false, true])('keeps the brass label at 4.5:1 or better (active=%s)', (active) => {
        render(
            <LatchButton variant="primary" active={active}>
                Play
            </LatchButton>
        );
        const button = screen.getByRole('button', { name: 'Play' });
        const surfaces = [
            ...gradientSurfaces(theme, 'daw-brass'),
            ...gradientSurfaces(theme, 'daw-brass-hover'),
            ...gradientSurfaces(theme, 'daw-brass-pressed'),
        ];

        expect(shortfalls(theme, labelColor(theme, button), surfaces, 4.5)).toEqual([]);
    });
});
