import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { type Theme, contrastRatio, readThemeToken, THEMES } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { parseCssColor } from '#/utils/UI/signalInk';

import { DEFAULT_CLIP_COLOR } from '../../../../renderers/pianoRoll/notePalette';
import { usePointLane } from '../usePointLane';

const mocks = vi.hoisted(() => ({
    trackState: { tracks: [] as Array<{ id: string; clips: Array<{ id: string; color: string }> }> },
}));

vi.mock('#/infra/store/useStore', () => ({ useStore: () => mocks.trackState }));

const STOCK_CLIP_COLORS = [...CLIP_COLOR_PRESETS, ...TRACK_COLOR_PRESETS, DEFAULT_CLIP_COLOR];
const THEME_TOKENS = ['--color-piano-roll-lane', '--color-piano-roll-note-ink'];

const applyTheme = (theme: Theme): void => {
    for (const token of THEME_TOKENS) {
        document.documentElement.style.setProperty(token, readThemeToken(theme, token));
    }
};

const renderPointLane = (clipColor: string) => {
    mocks.trackState.tracks = [{ id: 'track-1', clips: [{ id: 'clip-1', color: clipColor }] }];
    return renderHook(() =>
        usePointLane({ clipId: 'clip-1', scrollRef: { current: null }, beatWidth: 40, midValue: 64 })
    );
};

const toHex = (color: string): string => {
    const rgba = parseCssColor(color);
    if (!rgba) {
        throw new TypeError(`Unreadable colour ${color}`);
    }
    const pairs = rgba.slice(0, 3).map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${pairs.join('')}`;
};

afterEach(() => {
    for (const token of THEME_TOKENS) {
        document.documentElement.style.removeProperty(token);
    }
    resetResolvedTokenCache();
});

describe.each(THEMES)('%s point lane colour', (theme) => {
    it('reads at 3:1 on the lane for every stock clip colour', () => {
        applyTheme(theme);
        const lane = readThemeToken(theme, '--color-piano-roll-lane');

        for (const clipColor of STOCK_CLIP_COLORS) {
            const { result, unmount } = renderPointLane(clipColor);

            expect(contrastRatio(toHex(result.current.color), lane), clipColor).toBeGreaterThanOrEqual(3);
            unmount();
        }
    });
});

describe('point lane colour', () => {
    it('follows the theme for an unchanged clip', async () => {
        applyTheme('dark');
        const { result } = renderPointLane(DEFAULT_CLIP_COLOR);
        const darkColor = result.current.color;

        applyTheme('light');

        await waitFor(() => expect(result.current.color).not.toBe(darkColor));
    });
});
