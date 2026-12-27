/**
 * Spectrogram colours follow the document theme.
 *
 * Two claims are under test:
 *  - the colour ramp runs from the bed towards the text end in each theme: louder
 *    is brighter in Dark and darker in Light, so its luminance is monotone against
 *    the grain of neither theme;
 *  - a theme switch while the spectrogram is open clears the history to the new bed
 *    and paints the next column with the new theme's table.
 */
import { render, waitFor, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { Spectrogram } from '../Spectrogram';

const SAMPLE_RATE = 48_000;
const BIN_COUNT = 1024;
const WIDTH = 40;
const HEIGHT = 60;
const LEVEL_STEPS = 65;
const SCREEN_TOKENS = ['--color-screen', '--color-screen-trace', '--color-screen-heat', '--color-screen-lit'];
const RAMP_TOLERANCE = 0.001;
/** Allowed luminance change per level step: louder is brighter in Dark and darker in Light. */
const RAMP_STEP_BOUNDS: Record<Theme, { minChange: number; maxChange: number }> = {
    dark: { minChange: -RAMP_TOLERANCE, maxChange: Number.POSITIVE_INFINITY },
    light: { minChange: Number.NEGATIVE_INFINITY, maxChange: RAMP_TOLERANCE },
};

type Pixel = { r: number; g: number; b: number };
type FillRect = { fillStyle: string; x: number; y: number; w: number; h: number };

let writeSpectrum: (target: Float32Array) => void = () => {};
/** Pixel of row 0 for every column the component has written, in paint order. */
let columns: Pixel[][] = [];
let fillRects: FillRect[] = [];
let frameCallbacks: FrameRequestCallback[] = [];

const fakeAnalyser = {
    frequencyBinCount: BIN_COUNT,
    context: { sampleRate: SAMPLE_RATE },
    getFloatFrequencyData: (target: Float32Array) => writeSpectrum(target),
};

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterSpectrumAnalyser: () => fakeAnalyser,
    getTrackSpectrumAnalyser: () => undefined,
}));

vi.mock('../ScreenFrame', () => ({
    ScreenFrame: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

/** A spectrum with every bin at `db`, so each row of the column carries that level. */
const flatSpectrum =
    (db: number) =>
    (target: Float32Array): void => {
        target.fill(db);
    };

const createRecordingContext = () => ({
    fillStyle: '',
    globalAlpha: 1,
    fillRect: (x: number, y: number, w: number, h: number) => {
        fillRects.push({ fillStyle: context.fillStyle, x, y, w, h });
    },
    createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
    }),
    putImageData: (image: { width: number; height: number; data: Uint8ClampedArray }) => {
        const pixels: Pixel[] = [];
        for (let row = 0; row < image.height; row++) {
            const base = row * image.width * 4;
            pixels.push({ r: image.data[base]!, g: image.data[base + 1]!, b: image.data[base + 2]! });
        }
        columns.push(pixels);
    },
});

let context = createRecordingContext();

/** Sets the screen tokens and the theme class the way the theme switch does. */
const applyTheme = (theme: Theme): void => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    for (const name of SCREEN_TOKENS) {
        root.style.setProperty(name, readThemeToken(theme, name));
    }
};

const runNextFrame = (): void => {
    frameCallbacks.shift()?.(0);
};

const hexToPixel = (hex: string): Pixel => ({
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
});

const linearChannel = (value: number): number => {
    const srgb = value / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
};

/** WCAG 2 relative luminance of an 8-bit sRGB pixel. */
const relativeLuminance = ({ r, g, b }: Pixel): number =>
    0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);

const contrastRatio = (first: Pixel, second: Pixel): number => {
    const [lighter, darker] = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => b - a);
    return (lighter! + 0.05) / (darker! + 0.05);
};

/** Renders at the bottom of the scale, then steps the level up to 0 dB, one column per step. */
const paintLevelSweep = (): Pixel[] => {
    const levelsDb = Array.from({ length: LEVEL_STEPS }, (_, step) => -90 + (step * 90) / (LEVEL_STEPS - 1));
    writeSpectrum = flatSpectrum(levelsDb[0]!);
    const { unmount } = render(<Spectrogram width={WIDTH} height={HEIGHT} />);

    const rowZero: Pixel[] = [columns.at(-1)![0]!];
    for (const db of levelsDb.slice(1)) {
        writeSpectrum = flatSpectrum(db);
        runNextFrame();
        rowZero.push(columns.at(-1)![0]!);
    }
    unmount();
    return rowZero;
};

describe('Spectrogram theme', () => {
    beforeEach(() => {
        columns = [];
        fillRects = [];
        frameCallbacks = [];
        context = createRecordingContext();
        HTMLCanvasElement.prototype.getContext = (() =>
            context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frameCallbacks.push(callback);
            return frameCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', () => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    describe.each(THEMES)('colour ramp in %s', (theme) => {
        it('is monotone against the bed as the level rises', () => {
            applyTheme(theme);
            // Tokens are read through a cache that only clears on a mutation delivered later, so clear it now.
            resetResolvedTokenCache();

            const rowZero = paintLevelSweep();
            const luminances = rowZero.map(relativeLuminance);
            const { minChange, maxChange } = RAMP_STEP_BOUNDS[theme];

            for (let step = 1; step < luminances.length; step++) {
                const change = luminances[step]! - luminances[step - 1]!;
                expect(change).toBeGreaterThanOrEqual(minChange);
                expect(change).toBeLessThanOrEqual(maxChange);
            }
        });

        it('paints the loud end clearly different from the bed', () => {
            applyTheme(theme);
            resetResolvedTokenCache();

            const rowZero = paintLevelSweep();

            expect(contrastRatio(rowZero[0]!, rowZero.at(-1)!)).toBeGreaterThan(4.5);
        });

        it('paints the bed at the bottom of the scale and the lit colour at the top', () => {
            applyTheme(theme);
            resetResolvedTokenCache();

            const rowZero = paintLevelSweep();

            expect(rowZero[0]).toEqual(hexToPixel(readThemeToken(theme, '--color-screen')));
            expect(rowZero.at(-1)).toEqual(hexToPixel(readThemeToken(theme, '--color-screen-lit')));
        });
    });

    it('clears to the new bed and repaints with the new table when the theme switches while open', async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        writeSpectrum = flatSpectrum(0);
        const { container, unmount } = render(<Spectrogram width={WIDTH} height={HEIGHT} />);
        const canvas = container.querySelector('canvas')!;
        runNextFrame();
        const lightBed = readThemeToken('light', '--color-screen');
        const lightLit = hexToPixel(readThemeToken('light', '--color-screen-lit'));

        act(() => {
            applyTheme('light');
        });

        await waitFor(() => {
            expect(fillRects).toContainEqual({ fillStyle: lightBed, x: 0, y: 0, w: WIDTH, h: HEIGHT });
        });
        await waitFor(() => {
            expect(columns.at(-1)?.[0]).toEqual(lightLit);
        });
        expect(container.querySelector('canvas')).toBe(canvas);
        unmount();
    });
});
