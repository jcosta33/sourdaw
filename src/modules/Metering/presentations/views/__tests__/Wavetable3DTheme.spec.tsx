/**
 * The wavetable repaints in the new theme.
 *
 * The frames are passed as a stable prop, so nothing but the theme revision can
 * trigger the repaint: without frames held stable, a rebuilt default frame set on
 * each render would repaint the canvas and hide a missing theme subscription.
 */
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { Wavetable3D } from '../Wavetable3D';

const WIDTH = 200;
const HEIGHT = 150;
const SCREEN_TOKENS = ['--color-screen', '--color-screen-label', '--color-screen-trace'];

/** Defined once at module scope so every render receives the same array. */
const STABLE_FRAMES = [new Float32Array([-1, 0, 1, 0]), new Float32Array([0.5, -0.5, 0, 1])];

let bedFills: string[];
let strokeColours: string[];
let fillStyle: string;
let strokeStyle: string;

const createRecordingContext = () => ({
    globalAlpha: 1,
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    get fillStyle(): string {
        return fillStyle;
    },
    set fillStyle(value: string) {
        fillStyle = value;
    },
    get strokeStyle(): string {
        return strokeStyle;
    },
    set strokeStyle(value: string) {
        strokeStyle = value;
    },
    clearRect: () => {},
    setTransform: () => {},
    fillRect: (_x: number, _y: number, width: number, height: number) => {
        if (width === WIDTH && height === HEIGHT) {
            bedFills.push(fillStyle);
        }
    },
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {
        strokeColours.push(strokeStyle);
    },
    fillText: () => {},
});

/** Sets the screen tokens and the theme class the way the theme switch does. */
const applyTheme = (theme: Theme): void => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    for (const name of SCREEN_TOKENS) {
        root.style.setProperty(name, readThemeToken(theme, name));
    }
};

describe('Wavetable3D theme', () => {
    beforeEach(() => {
        bedFills = [];
        strokeColours = [];
        fillStyle = '';
        strokeStyle = '';
        const context = createRecordingContext();
        HTMLCanvasElement.prototype.getContext = (() =>
            context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    });

    afterEach(() => {
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    it('repaints the bed and the traces in the light colours after a switch while mounted', async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        const { container, unmount } = render(<Wavetable3D frames={STABLE_FRAMES} width={WIDTH} height={HEIGHT} />);
        const canvas = container.querySelector('canvas')!;
        const darkTrace = readThemeToken('dark', '--color-screen-trace');
        expect(strokeColours.at(-1)).toBe(darkTrace);

        const lightBed = readThemeToken('light', '--color-screen');
        const lightTrace = readThemeToken('light', '--color-screen-trace');
        bedFills = [];
        strokeColours = [];
        act(() => {
            applyTheme('light');
        });

        await waitFor(() => {
            expect(bedFills).toContain(lightBed);
        });
        expect(bedFills.at(-1)).toBe(lightBed);
        expect(container.querySelector('canvas')).toBe(canvas);
        expect(strokeColours.length).toBeGreaterThan(0);
        expect(strokeColours.every((colour) => colour === lightTrace)).toBe(true);
        unmount();
    });
});
