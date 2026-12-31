import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { backgroundPaint } from '#/styles/testing/backgroundPaint';
import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { AutomationLaneHeader } from '../AutomationLaneHeader';

/**
 * Each heading text with its ink and the opaque ground of its badge: the base surface, under a wash of
 * `washShare` of `washToken` where the badge has a tone.
 */
const HEADING_TEXTS = [
    {
        text: 'Volume',
        ink: 'text-muted-foreground',
        inkToken: '--color-muted-foreground',
        ground: 'bg-surface-base',
        washToken: '--color-surface-base',
        washShare: 0,
    },
    {
        text: '75%',
        ink: 'text-muted-foreground',
        inkToken: '--color-muted-foreground',
        ground: 'bg-surface-base',
        washToken: '--color-surface-base',
        washShare: 0,
    },
    {
        text: 'DRAW',
        ink: 'text-[var(--color-accent-peach)]',
        inkToken: '--color-accent-peach',
        ground: 'bg-[color-mix(in_srgb,var(--color-accent-peach)_12%,var(--color-surface-base))]',
        washToken: '--color-accent-peach',
        washShare: 0.12,
    },
    {
        text: 'Y:20–80%',
        ink: 'text-[var(--color-accent-cyan)]',
        inkToken: '--color-accent-cyan',
        ground: 'bg-[color-mix(in_srgb,var(--color-accent-cyan)_12%,var(--color-surface-base))]',
        washToken: '--color-accent-cyan',
        washShare: 0.12,
    },
];

describe.each(THEMES)('%s automation lane heading', (theme) => {
    it.each(HEADING_TEXTS)('reads $text at 4.5:1 or better, at its full colour', (heading) => {
        render(
            <AutomationLaneHeader
                parameterName="Volume"
                parameterId="volume"
                curveColor="#ff0000"
                currentValue={0.75}
                isDrawMode={true}
                isYZoomed={true}
                viewMin={0.2}
                viewMax={0.8}
            />
        );
        const badge = screen.getByText(heading.text);
        const colouring = Array.from(badge.classList).filter((name) => /^(?:text-(?!caption)|opacity-)/u.test(name));

        expect(colouring).toEqual([heading.ink]);
        expect(backgroundPaint(badge)).toEqual([heading.ground]);

        const base = readThemeToken(theme, '--color-surface-base');
        const ground = mix(readThemeToken(theme, heading.washToken), base, heading.washShare);
        expect(contrastRatio(readThemeToken(theme, heading.inkToken), ground)).toBeGreaterThanOrEqual(4.5);
    });
});
