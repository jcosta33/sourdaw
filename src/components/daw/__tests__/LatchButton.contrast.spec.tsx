import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { gradientSurfaces, litKeySurface, shortfalls, textColor, type Painted } from '#/styles/testing/controlSurfaces';
import { colorDistance, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { LatchButton } from '../LatchButton';

const KEY_VARIANTS = ['lit', 'solo', 'mute', 'record', 'play'] as const;

/** The meanings that sit side by side on a channel strip and must be told apart by colour. */
const NEIGHBOUR_VARIANTS = ['solo', 'mute', 'record', 'play'] as const;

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

describe.each(THEMES)('LatchButton contrast in %s', (theme) => {
    it.each(KEY_VARIANTS)('keeps the %s label at 4.5:1 or better on every surface of its key', (variant) => {
        render(
            <LatchButton active variant={variant}>
                {variant}
            </LatchButton>
        );
        const button = screen.getByRole('button', { name: variant });
        expect(button).toHaveClass('daw-key-on');
        const surfaces = [...gradientSurfaces(theme, 'daw-key'), litKeySurface(theme, button)];

        expect(shortfalls(theme, labelColor(theme, button), surfaces, 4.5)).toEqual([]);
    });

    it('keeps the painted labels of lit solo, mute, record and play at least 6.5 apart (labels only; signalColors.spec holds the signal colours to their own limit)', () => {
        const painted = NEIGHBOUR_VARIANTS.map((variant) => {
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
                .filter(({ distance }) => distance < 6.5)
        );

        expect(painted).toHaveLength(4);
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
        const surfaces = [...gradientSurfaces(theme, 'daw-brass'), ...gradientSurfaces(theme, 'daw-brass-pressed')];

        expect(shortfalls(theme, labelColor(theme, button), surfaces, 4.5)).toEqual([]);
    });
});
