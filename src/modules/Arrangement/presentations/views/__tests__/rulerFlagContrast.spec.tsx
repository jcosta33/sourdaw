import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { liftSignalColor, mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import { MARKER_COLOR_PRESETS } from '../../../models/ColorPalette';
import { RulerMarkerFlag } from '../RulerMarkerFlag';
import { TimelineChromeSurface } from '../TimelineChromeSurface';

/** WCAG's floor for a graphic that carries meaning. */
const MINIMUM = 3;

const renderFlag = (tint: string | null) =>
    render(<RulerMarkerFlag flag={{ id: 'm', beat: 0, name: 'M', tint, poleX: 0, nameSpan: null }} />);

/** The token of the ground the ruler's surface paints under its flags. */
const groundToken = (): string => {
    const { container, unmount } = render(<TimelineChromeSurface tone="slot" />);
    const classes = container.firstElementChild?.className ?? '';
    const [, name] = /(?:^| )bg-([\w-]+)/.exec(classes) ?? [];
    unmount();
    if (!name) {
        throw new Error(`no ground in ${classes}`);
    }
    return `--color-${name}`;
};

/** The two tokens of the flag's ink, read from the class a tinted flag renders with. */
const inkTokens = (): { mixToken: string; lineToken: string } => {
    const { container, unmount } = renderFlag(MARKER_COLOR_PRESETS[1]);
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

/** The token a default flag's cloth takes its colour from, read from the button that holds it. */
const neutralClothToken = (): string => {
    const { unmount } = renderFlag(null);
    const classes = screen.getByTestId('marker-cloth').parentElement?.className ?? '';
    const [, name] = /(?:^| )text-(text-[\w-]+)/.exec(classes) ?? [];
    unmount();
    if (!name) {
        throw new Error(`no cloth colour in ${classes}`);
    }
    return `--color-${name}`;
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

const onGround = (theme: Theme, ink: string): number => contrastRatio(ink, readThemeToken(theme, groundToken()));

const clothContrast = (theme: Theme, preset: string): number => {
    const { mixToken, lineToken } = inkTokens();
    const weight = Number.parseFloat(readThemeToken(theme, mixToken)) / 100;
    const ink = mixOklab(rgba(liftSignalColor(preset)), weight, rgba(readThemeToken(theme, lineToken)));
    return onGround(theme, hex(ink));
};

describe('tinted marker cloth', () => {
    it.each(THEMES.flatMap((theme) => MARKER_COLOR_PRESETS.map((preset) => ({ theme, preset }))))(
        'reaches 3:1 against the ruler ground in $theme for $preset',
        ({ theme, preset }) => {
            expect(clothContrast(theme, preset)).toBeGreaterThanOrEqual(MINIMUM);
        }
    );
});

/** The token the dark theme's pole resolves to: its own ground, with none of the flag's ink over it. */
const poleTokens = (tint: string | null): { share: string; ground: string } => {
    const { unmount } = renderFlag(tint);
    const classes = screen.getByTestId('marker-pole').className;
    const [, share, ground] =
        /bg-\[color-mix\(in_oklab,var\(--[\w-]+\)_var\((--[\w-]+)\),var\((--[\w-]+)\)\)\]/.exec(classes) ?? [];
    unmount();
    if (!share || !ground) {
        throw new Error(`no pole mix in ${classes}`);
    }
    return { share, ground };
};

describe('the marker flag’s strength in the dark theme', () => {
    it('keeps the most quiet tinted cloth close above 3:1', () => {
        const worst = Math.min(...MARKER_COLOR_PRESETS.map((preset) => clothContrast('dark', preset)));

        expect(worst).toBeLessThanOrEqual(3.1);
    });

    it('leaves the light theme’s cloth on the section line’s mix', () => {
        expect(readThemeToken('light', inkTokens().mixToken)).toBe(
            readThemeToken('light', '--timeline-section-line-mix')
        );
    });

    it.each([null, MARKER_COLOR_PRESETS[1]])('stands a pole of tint %s at the ruler’s bar line', (tint) => {
        const { share, ground } = poleTokens(tint);

        expect(readThemeToken('dark', share)).toBe('0%');
        expect(readThemeToken('dark', ground)).toBe(readThemeToken('dark', '--color-timeline-ruler-bar'));
        expect(readThemeToken('light', share)).toBe('40%');
        expect(readThemeToken('light', ground)).toBe('transparent');
    });

    it.each(THEMES)('writes a marker’s name at 4.5:1 or more in %s', (theme) => {
        expect(onGround(theme, readThemeToken(theme, '--color-text-secondary'))).toBeGreaterThanOrEqual(4.5);
    });
});

describe('a default flag on the ruler', () => {
    it.each(THEMES)('has a cloth that reaches 3:1 against the ground in %s', (theme) => {
        expect(onGround(theme, readThemeToken(theme, neutralClothToken()))).toBeGreaterThanOrEqual(MINIMUM);
    });

    it.each(THEMES)('has a focus ring that reaches 3:1 against the ground in %s', (theme) => {
        expect(onGround(theme, readThemeToken(theme, '--color-border-focus'))).toBeGreaterThanOrEqual(MINIMUM);
    });
});
