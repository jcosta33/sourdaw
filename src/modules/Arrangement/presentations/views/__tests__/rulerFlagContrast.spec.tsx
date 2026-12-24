import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { liftSignalColor, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import { MARKER_COLOR_PRESETS } from '../../../models/ColorPalette';
import { RulerMarkerFlag } from '../RulerMarkerFlag';

/** WCAG's floor for a graphic that carries meaning. */
const MINIMUM = 3;

/** The two tokens of the flag's ink, read from the class a tinted flag renders with. */
const inkTokens = (): { mixToken: string; lineToken: string } => {
    const { container, unmount } = render(
        <RulerMarkerFlag
            flag={{
                id: 'm',
                beat: 0,
                name: 'M',
                tint: MARKER_COLOR_PRESETS[1],
                poleX: 0,
                numberX: null,
                nameSpan: null,
            }}
        />
    );
    const classes = container.firstElementChild?.className ?? '';
    const [, mixToken, lineToken] =
        /--flag-ink:color-mix\(in_oklab,var\(--signal\)_var\((--[\w-]+)\),var\((--[\w-]+)\)\)/.exec(classes) ?? [];
    expect(screen.getByTestId('marker-cloth').parentElement).toHaveClass('text-[color:var(--flag-ink)]');
    unmount();
    if (!mixToken || !lineToken) {
        throw new Error(`no ink mix in ${classes}`);
    }
    return { mixToken, lineToken };
};

const rgba = (color: string): Rgba => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`unreadable colour ${color}`);
    }
    return parsed;
};

const hex = ([red, green, blue]: Rgba): string =>
    `#${[red, green, blue]
        .map((channel) =>
            Math.round(channel * 255)
                .toString(16)
                .padStart(2, '0')
        )
        .join('')}`;

const clothContrast = (theme: Theme, preset: string): number => {
    const { mixToken, lineToken } = inkTokens();
    const weight = Number.parseFloat(readThemeToken(theme, mixToken)) / 100;
    const ink = mixOklab(rgba(liftSignalColor(preset)), weight, rgba(readThemeToken(theme, lineToken)));
    return contrastRatio(hex(ink), readThemeToken(theme, '--color-timeline-header-slot'));
};

describe('tinted marker cloth', () => {
    it.each(THEMES.flatMap((theme) => MARKER_COLOR_PRESETS.map((preset) => ({ theme, preset }))))(
        'reaches 3:1 against the ruler ground in $theme for $preset',
        ({ theme, preset }) => {
            expect(clothContrast(theme, preset)).toBeGreaterThanOrEqual(MINIMUM);
        }
    );
});
