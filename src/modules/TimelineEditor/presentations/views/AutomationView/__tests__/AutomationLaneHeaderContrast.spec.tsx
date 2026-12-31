import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { backgroundPaint } from '#/styles/testing/backgroundPaint';
import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { AutomationLaneHeader } from '../AutomationLaneHeader';

/** Each heading text with its ink, and the wash its badge lays over the lane. */
const HEADING_TEXTS = [
    {
        text: '75%',
        ink: 'text-muted-foreground',
        inkToken: '--color-muted-foreground',
        wash: 'bg-surface-base/80',
        washToken: '--color-surface-base',
        washAlpha: 0.8,
    },
    {
        text: 'DRAW',
        ink: 'text-[var(--color-accent-peach)]',
        inkToken: '--color-accent-peach',
        wash: 'bg-[var(--color-accent-peach)]/12',
        washToken: '--color-accent-peach',
        washAlpha: 0.12,
    },
    {
        text: 'Y:20–80%',
        ink: 'text-[var(--color-accent-cyan)]',
        inkToken: '--color-accent-cyan',
        wash: 'bg-[var(--color-accent-cyan)]/12',
        washToken: '--color-accent-cyan',
        washAlpha: 0.12,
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
        expect(backgroundPaint(badge)).toEqual([heading.wash]);

        const lane = readThemeToken(theme, '--color-automation-lane');
        const ground = mix(readThemeToken(theme, heading.washToken), lane, heading.washAlpha);
        expect(contrastRatio(readThemeToken(theme, heading.inkToken), ground)).toBeGreaterThanOrEqual(4.5);
    });
});
