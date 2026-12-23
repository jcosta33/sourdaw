/**
 * Level meter colours follow the document theme without restarting the meter.
 *
 * The gradient and the bed are read from the theme; the meter's state (held peak,
 * VU ballistics, scheduler registration) must survive the switch untouched. Restarting
 * the meter would drop the held peak and register again, so both are asserted.
 */
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { LevelMeter } from '../LevelMeter';

const mocks = vi.hoisted(() => ({
    getMasterPeakLevel: vi.fn<(frameTime?: number) => number | null>(() => 0),
    getTrackPeakLevel: vi.fn(() => 0),
    register: vi.fn(),
    unregister: vi.fn(),
    scheduledTick: null as ((currentTime: DOMHighResTimeStamp, deltaMs: number) => void) | null,
}));

vi.mock('#/modules/AudioEngine/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/AudioEngine/useCases')>(
        '#/modules/AudioEngine/useCases'
    );

    return {
        ...actual,
        getMasterPeakLevel: mocks.getMasterPeakLevel,
        getTrackPeakLevel: mocks.getTrackPeakLevel,
    };
});

vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: mocks.register.mockImplementation(
            (_id: string, callback: (currentTime: DOMHighResTimeStamp, deltaMs: number) => void) => {
                mocks.scheduledTick = callback;
            }
        ),
        unregister: mocks.unregister,
    },
}));

const OriginalResizeObserver = globalThis.ResizeObserver;

/** Reports a fixed 8 x 100 column on observe, as a laid-out meter would. */
class FixedSizeResizeObserver {
    private callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
    }

    observe(target: Element): void {
        this.callback(
            [{ target, contentRect: DOMRectReadOnly.fromRect({ width: 8, height: 100 }) } as ResizeObserverEntry],
            this
        );
    }

    unobserve(): void {}

    disconnect(): void {}
}

type FillRect = { fillStyle: unknown; x: number; y: number; w: number; h: number };
type Gradient = { stops: { offset: number; color: string }[]; addColorStop: (offset: number, color: string) => void };

let fillRects: FillRect[] = [];
let gradients: Gradient[] = [];
let context: ReturnType<typeof createRecordingContext>;

const createRecordingContext = () => {
    const recording = {
        fillStyle: '' as unknown,
        globalAlpha: 1,
        fillRect: (x: number, y: number, w: number, h: number) => {
            fillRects.push({ fillStyle: recording.fillStyle, x, y, w, h });
        },
        clearRect: () => {},
        setTransform: () => {},
        createLinearGradient: (): Gradient => {
            const gradient: Gradient = {
                stops: [],
                addColorStop: (offset: number, color: string) => {
                    gradient.stops.push({ offset, color });
                },
            };
            gradients.push(gradient);
            return gradient;
        },
    };
    return recording;
};

/** Sets the screen tokens and the theme class the way the theme switch does. */
const applyTheme = (theme: Theme): void => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    for (const name of SCREEN_TOKENS) {
        root.style.setProperty(name, readThemeToken(theme, name));
    }
};

const SCREEN_TOKENS = [
    '--color-screen',
    '--color-screen-grid',
    '--color-screen-meter-safe',
    '--color-screen-meter-hot',
    '--color-screen-meter-clip',
];

/** The gradient stop colours in order, as the meter writes them: safe, hot, clip. */
const stopColors = (gradient: Gradient): string[] => gradient.stops.map((stop) => stop.color);

/** One meter frame at `time`, returning the fills it drew. */
const tickAt = (time: number): FillRect[] => {
    fillRects = [];
    mocks.scheduledTick!(time, 16);
    return fillRects;
};

describe('LevelMeter theme', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.scheduledTick = null;
        mocks.getMasterPeakLevel.mockReturnValue(0);
        mocks.getTrackPeakLevel.mockReturnValue(0);
        fillRects = [];
        gradients = [];
        context = createRecordingContext();
        HTMLCanvasElement.prototype.getContext = (() =>
            context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
        globalThis.ResizeObserver = FixedSizeResizeObserver;
    });

    afterEach(() => {
        globalThis.ResizeObserver = OriginalResizeObserver;
        document.documentElement.className = '';
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    it('rebuilds the gradient with the light stops and paints the light bed after a switch while mounted', async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        // Full scale holds the peak line at the top, so the held peak is visible.
        mocks.getMasterPeakLevel.mockReturnValue(1);
        const { unmount } = render(<LevelMeter trackId={null} />);
        tickAt(0);
        const gradientsBeforeSwitch = gradients.length;

        act(() => {
            applyTheme('light');
        });

        await waitFor(() => {
            expect(gradients.length).toBeGreaterThan(gradientsBeforeSwitch);
        });
        const lightGradient = gradients.at(-1)!;
        expect(stopColors(lightGradient)).toEqual([
            readThemeToken('light', '--color-screen-meter-safe'),
            readThemeToken('light', '--color-screen-meter-safe'),
            readThemeToken('light', '--color-screen-meter-hot'),
            readThemeToken('light', '--color-screen-meter-hot'),
            readThemeToken('light', '--color-screen-meter-clip'),
            readThemeToken('light', '--color-screen-meter-clip'),
        ]);

        const lightBed = readThemeToken('light', '--color-screen');
        const frame = tickAt(16);
        expect(frame).toContainEqual({ fillStyle: lightBed, x: 0, y: 0, w: 8, h: 100 });
        unmount();
    });

    it('keeps the scheduler registration and the held peak across a switch', async () => {
        applyTheme('dark');
        resetResolvedTokenCache();
        // Full scale at t=0 parks the hold line at the top; silence after that keeps the hold inside its window.
        mocks.getMasterPeakLevel.mockReturnValue(1);
        const { unmount } = render(<LevelMeter trackId={null} />);
        tickAt(0);
        mocks.getMasterPeakLevel.mockReturnValue(0);
        tickAt(16);
        const registrationsBeforeSwitch = mocks.register.mock.calls.length;
        const unregistrationsBeforeSwitch = mocks.unregister.mock.calls.length;
        const gradientsBeforeSwitch = gradients.length;

        act(() => {
            applyTheme('light');
        });
        await waitFor(() => {
            expect(gradients.length).toBeGreaterThan(gradientsBeforeSwitch);
        });

        // Still inside the 1500 ms hold window, so a reset peak would not draw the hold line.
        const frame = tickAt(32);
        expect(frame.filter((rect) => rect.h === 1.5)).toHaveLength(1);
        expect(mocks.register).toHaveBeenCalledTimes(registrationsBeforeSwitch);
        expect(mocks.unregister).toHaveBeenCalledTimes(unregistrationsBeforeSwitch);
        unmount();
    });
});
