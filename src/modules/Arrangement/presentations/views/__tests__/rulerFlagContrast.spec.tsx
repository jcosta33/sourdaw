import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { mixOklab, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import { MARKER_COLOR_PRESETS } from '../../../models/ColorPalette';
import { markerStore } from '../../../stores/markerStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { BeatRulerBar } from '../BeatRulerBar';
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

/** A tinted flag's signal colour and the two tokens of its ink, read from what it renders with. */
const tintedInk = (preset: string): { signal: string; mixToken: string; lineToken: string } => {
    const { container, unmount } = renderFlag(preset);
    const wrapper = container.firstElementChild;
    const classes = wrapper?.className ?? '';
    const signal = wrapper instanceof HTMLElement ? wrapper.style.getPropertyValue('--signal') : '';
    const [, mixToken, lineToken] =
        /--flag-ink:color-mix\(in_oklab,var\(--signal\)_var\((--[\w-]+)\),var\((--[\w-]+)\)\)/.exec(classes) ?? [];
    const cloth = screen.getByTestId('marker-cloth');
    expect(cloth).toHaveClass('bg-current');
    expect(cloth.parentElement).toHaveClass('text-[color:var(--flag-ink)]');
    unmount();
    if (!signal || !mixToken || !lineToken) {
        throw new Error(`no ink mix in ${classes} of signal ${signal}`);
    }
    return { signal, mixToken, lineToken };
};

/** The token a default flag's cloth takes its colour from, read from the button that holds it. */
const neutralClothToken = (): string => {
    const { unmount } = renderFlag(null);
    const cloth = screen.getByTestId('marker-cloth');
    expect(cloth).toHaveClass('bg-current');
    const classes = cloth.parentElement?.className ?? '';
    const [, name] = /(?:^| )text-(text-[\w-]+)/.exec(classes) ?? [];
    unmount();
    if (!name) {
        throw new Error(`no cloth colour in ${classes}`);
    }
    return `--color-${name}`;
};

/** The token the focused flag's ring is drawn in, read from the class its button renders with. */
const ringToken = (): string => {
    const { unmount } = renderFlag(null);
    const classes = screen.getByRole('button').className;
    const [, name] = /(?:^| )focus-visible:ring-(ring[\w-]*)(?: |$)/.exec(classes) ?? [];
    unmount();
    if (!name) {
        throw new Error(`no focus ring in ${classes}`);
    }
    return `--color-${name}`;
};

/** The token the ruler's canvas writes a marker's name in, found by giving each candidate its own colour. */
const nameToken = (): string => {
    const sentinels = new Map(
        [
            '--color-timeline-header-slot',
            '--color-timeline-ruler-bar',
            '--color-text-primary',
            '--color-text-secondary',
            '--color-text-tertiary',
            '--color-timeline-loop',
            '--color-timeline-loop-off',
        ].map((token, index) => [`#00000${index + 1}`, token])
    );
    const root = document.documentElement;
    for (const [colour, token] of sentinels) {
        root.style.setProperty(token, colour);
    }
    resetResolvedTokenCache();
    const context = document.createElement('canvas').getContext('2d')!;
    let nameColour = '';
    const textSpy = vi.spyOn(context, 'fillText').mockImplementation((text) => {
        if (text === 'Verse' && typeof context.fillStyle === 'string') {
            nameColour = context.fillStyle;
        }
    });
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
    markerStore.set({
        markers: [{ id: 'm', name: 'Verse', beat: 9, color: MARKER_COLOR_PRESETS[0] }],
        sections: [],
    });

    const { unmount } = render(<BeatRulerBar />);
    unmount();

    markerStore.set({ markers: [], sections: [] });
    textSpy.mockRestore();
    widthSpy.mockRestore();
    for (const token of sentinels.values()) {
        root.style.removeProperty(token);
    }
    resetResolvedTokenCache();
    const token = sentinels.get(nameColour);
    if (!token) {
        throw new Error(`no name drawn in a known token, but in "${nameColour}"`);
    }
    return token;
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
    const { signal, mixToken, lineToken } = tintedInk(preset);
    const weight = Number.parseFloat(readThemeToken(theme, mixToken)) / 100;
    const ink = mixOklab(rgba(signal), weight, rgba(readThemeToken(theme, lineToken)));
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
        expect(readThemeToken('light', tintedInk(MARKER_COLOR_PRESETS[1]).mixToken)).toBe(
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
        expect(onGround(theme, readThemeToken(theme, nameToken()))).toBeGreaterThanOrEqual(4.5);
    });
});

describe('a default flag on the ruler', () => {
    it.each(THEMES)('has a cloth that reaches 3:1 against the ground in %s', (theme) => {
        expect(onGround(theme, readThemeToken(theme, neutralClothToken()))).toBeGreaterThanOrEqual(MINIMUM);
    });

    it.each(THEMES)('has a focus ring that reaches 3:1 against the ground in %s', (theme) => {
        expect(onGround(theme, readThemeToken(theme, ringToken()))).toBeGreaterThanOrEqual(MINIMUM);
    });
});
