/**
 * The spectrum analyzer's next frame after a live theme switch is painted in the
 * light bed and trace colours, on the same canvas.
 *
 * The display reads its colours in every frame rather than caching them, so the
 * switch needs no revision subscription: the frame loop alone carries the new theme.
 */
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { SpectrumAnalyzer } from '../SpectrumAnalyzer';

const SAMPLE_RATE = 48_000;
const BIN_COUNT = 1024;
const WIDTH = 300;
const HEIGHT = 120;
const SCREEN_TOKENS = ['--color-screen', '--color-screen-grid', '--color-screen-label', '--color-screen-trace'];

type FillRect = { fillStyle: string; width: number; height: number };

let fills: FillRect[];
let strokeColours: string[];
let pendingFrames: Map<number, FrameRequestCallback>;
let nextFrameId: number;
/** Canvas state shared by every 2D context this file hands out. */
let canvasState: Record<string | symbol, unknown>;

const fakeAnalyser = {
    frequencyBinCount: BIN_COUNT,
    getFloatFrequencyData: (target: Float32Array): void => {
        target.fill(-20);
    },
};

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterAnalyser: () => fakeAnalyser,
    getTrackAnalyser: () => undefined,
    getAudioSampleRate: () => SAMPLE_RATE,
}));

const resetCanvasState = (): void => {
    canvasState = {
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
    };
};

/** A 2D context that records fills and strokes; every other method is a no-op. */
const createRecordingContext = () =>
    new Proxy(
        {},
        {
            get: (_target, key) => {
                if (key === 'fillRect') {
                    return (_x: number, _y: number, width: number, height: number) => {
                        fills.push({ fillStyle: String(canvasState.fillStyle), width, height });
                    };
                }
                if (key === 'stroke') {
                    return () => {
                        strokeColours.push(String(canvasState.strokeStyle));
                    };
                }
                if (key in canvasState) {
                    return canvasState[key];
                }
                return () => {};
            },
            set: (_target, key, value) => {
                canvasState[key] = value;
                return true;
            },
        }
    );

/** Sets the screen tokens and the theme class the way the theme switch does. */
const applyTheme = (theme: Theme): void => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    for (const name of SCREEN_TOKENS) {
        root.style.setProperty(name, readThemeToken(theme, name));
    }
};

/** Fills that cover the whole canvas: the bed the frame starts from. */
const bedFills = (): string[] =>
    fills.filter((fill) => fill.width === WIDTH && fill.height === HEIGHT).map((fill) => fill.fillStyle);

/** Runs the newest frame the display has scheduled. */
const runPendingFrame = (): void => {
    const [id, frame] = [...pendingFrames.entries()].at(-1)!;
    pendingFrames.delete(id);
    frame(0);
};

describe('SpectrumAnalyzer theme', () => {
    beforeEach(() => {
        fills = [];
        strokeColours = [];
        pendingFrames = new Map();
        nextFrameId = 1;
        resetCanvasState();
        HTMLCanvasElement.prototype.getContext = (() =>
            createRecordingContext()) as unknown as typeof HTMLCanvasElement.prototype.getContext;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            const id = nextFrameId++;
            pendingFrames.set(id, callback);
            return id;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => {
            pendingFrames.delete(id);
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    it('paints the next frame in the light bed and trace colours on the same canvas after a live switch', async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        const { container, unmount } = render(<SpectrumAnalyzer width={WIDTH} height={HEIGHT} />);
        const canvas = container.querySelector('canvas')!;
        const darkTrace = readThemeToken('dark', '--color-screen-trace');
        expect(strokeColours).toContain(darkTrace);

        const lightBed = readThemeToken('light', '--color-screen');
        const lightTrace = readThemeToken('light', '--color-screen-trace');
        fills = [];
        strokeColours = [];
        act(() => {
            applyTheme('light');
        });

        // Let the token cache's observer clear first, as it does before a browser's next frame.
        await act(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
        });
        // Each attempt records only its own frame, so the assertions below describe the frame that painted light.
        await waitFor(() => {
            fills = [];
            strokeColours = [];
            runPendingFrame();
            expect(bedFills().at(-1)).toBe(lightBed);
        });
        expect(strokeColours).toContain(lightTrace);
        expect(strokeColours).not.toContain(darkTrace);
        expect(container.querySelector('canvas')).toBe(canvas);
        unmount();
    });
});
