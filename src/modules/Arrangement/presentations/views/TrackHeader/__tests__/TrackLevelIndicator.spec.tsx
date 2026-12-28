import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getTrackAnalyser } from '#/modules/AudioEngine/useCases';
import { setDesktopWindowHidden } from '#/utils/DOM/windowVisibility';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { TrackLevelIndicator } from '../TrackLevelIndicator';

// TrackLevelIndicator drives a requestAnimationFrame loop that paints a stepped dB meter onto a
// canvas: the lit scale over the whole height, unlit ink over the part above the level, then the
// dark lines between the steps.

type Fill = { style: unknown; y: number; height: number };
type Gradient = { from: number; to: number; stops: [number, string][] };

const TOKENS = {
    '--color-meter-safe': '#010101',
    '--color-meter-hot': '#020202',
    '--color-meter-clip': '#030303',
    '--color-meter-unlit': '#040404',
    '--color-bg-well': '#050505',
};

const intersection = (target: Element, isIntersecting: boolean): IntersectionObserverEntry => ({
    target,
    isIntersecting,
    intersectionRatio: isIntersecting ? 1 : 0,
    boundingClientRect: new DOMRect(),
    intersectionRect: new DOMRect(),
    rootBounds: null,
    time: 0,
});

type NotifyIntersections = (entries: IntersectionObserverEntry[]) => void;

const makeAnalyser = (amplitude: number, fftSize = 1024): AnalyserNode => {
    return {
        fftSize,
        getFloatTimeDomainData: vi.fn((data: Float32Array) => {
            data.fill(amplitude);
        }),
    } as unknown as AnalyserNode;
};

const makeCapturingContext = () => {
    const fills: Fill[] = [];
    const gradients: Gradient[] = [];
    let style: unknown = '';
    const ctx = {
        scale: vi.fn(),
        clearRect: vi.fn(),
        fillRect: vi.fn((_x: number, y: number, _width: number, height: number) => {
            fills.push({ style, y, height });
        }),
        createLinearGradient: vi.fn((_x0: number, from: number, _x1: number, to: number) => {
            const gradient: Gradient = { from, to, stops: [] };
            gradients.push(gradient);
            return {
                addColorStop: (offset: number, colour: string) => gradient.stops.push([offset, colour]),
                gradient,
            };
        }),
        set fillStyle(value: unknown) {
            style = value;
        },
        canvas: null,
    } as unknown as CanvasRenderingContext2D;
    return { ctx, fills, gradients };
};

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackAnalyser: vi.fn(),
}));

/** The unlit cover of the most recent frame: its height is what the level leaves dark. */
const lastUnlitHeight = (fills: Fill[]): number | undefined =>
    fills.findLast((fill) => fill.style === TOKENS['--color-meter-unlit'])?.height;

describe('TrackLevelIndicator', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        for (const [name, value] of Object.entries(TOKENS)) {
            document.documentElement.style.setProperty(name, value);
        }
        resetResolvedTokenCache();
        setDesktopWindowHidden(false);
    });
    afterEach(() => {
        setDesktopWindowHidden(false);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    // Install a 2D context spy onto every canvas the component creates.
    const installContextSpy = (ctx: CanvasRenderingContext2D) => {
        const spy = vi.fn((type: string) => {
            if (type === '2d') {
                return ctx;
            }
            return null;
        });
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
            configurable: true,
            writable: true,
            value: spy,
        });
    };

    const fireFrame = () =>
        act(() => {
            vi.advanceTimersByTime(16);
        });

    it('only schedules and paints intersecting meters in a large track list', () => {
        const { ctx } = makeCapturingContext();
        installContextSpy(ctx);
        const analyser = makeAnalyser(0.05);
        vi.mocked(getTrackAnalyser).mockReturnValue(analyser);
        let notify: NotifyIntersections = () => {};
        const observed = new Set<Element>();
        class Observer {
            constructor(callback: NotifyIntersections) {
                notify = callback;
            }
            observe(target: Element) {
                observed.add(target);
            }
            unobserve(target: Element) {
                observed.delete(target);
            }
            disconnect() {
                observed.clear();
            }
        }
        vi.stubGlobal('IntersectionObserver', Observer);
        const { container, unmount } = render(
            <>
                {Array.from({ length: 128 }, (_, i) => (
                    <TrackLevelIndicator key={i} trackId={`${i}`} height={26} />
                ))}
            </>
        );
        const canvases = [...container.querySelectorAll('canvas')];
        act(() => notify(canvases.slice(0, 8).map((target) => intersection(target, true))));
        vi.mocked(getTrackAnalyser).mockClear();
        vi.mocked(ctx.clearRect).mockClear();
        fireFrame();
        expect({
            observed: observed.size,
            reads: vi.mocked(getTrackAnalyser).mock.calls.length,
            paints: vi.mocked(ctx.clearRect).mock.calls.length,
            pending: vi.getTimerCount(),
        }).toEqual({ observed: 128, reads: 8, paints: 8, pending: 8 });
        act(() =>
            notify([
                ...canvases.slice(0, 8).map((target) => intersection(target, false)),
                ...canvases.slice(8, 16).map((target) => intersection(target, true)),
            ])
        );
        vi.mocked(getTrackAnalyser).mockClear();
        fireFrame();
        expect(getTrackAnalyser).toHaveBeenCalledTimes(8);
        expect(vi.getTimerCount()).toBe(8);
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(vi.getTimerCount()).toBe(0);
        vi.mocked(getTrackAnalyser).mockClear();
        fireFrame();
        expect(getTrackAnalyser).not.toHaveBeenCalled();
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(getTrackAnalyser).toHaveBeenCalledTimes(8);
        expect(vi.getTimerCount()).toBe(8);
        unmount();
        expect(observed.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('stops reading and painting while the desktop window is hidden, and resumes on show', () => {
        const { ctx } = makeCapturingContext();
        installContextSpy(ctx);
        let notify: NotifyIntersections = () => {};
        class Observer {
            constructor(callback: NotifyIntersections) {
                notify = callback;
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        }
        vi.stubGlobal('IntersectionObserver', Observer);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0.05));
        const { container, unmount } = render(<TrackLevelIndicator trackId="one" height={26} />);
        const canvas = container.querySelector('canvas')!;
        act(() => notify([intersection(canvas, true)]));
        expect(vi.getTimerCount()).toBe(1);
        vi.mocked(getTrackAnalyser).mockClear();

        act(() => setDesktopWindowHidden(true));
        expect(vi.getTimerCount()).toBe(0);
        fireFrame();
        expect(getTrackAnalyser).not.toHaveBeenCalled();

        act(() => setDesktopWindowHidden(false));
        expect(vi.getTimerCount()).toBe(1);
        expect(getTrackAnalyser).toHaveBeenCalled();

        unmount();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('discards a hidden peak and reads fresh signal when re-entering', () => {
        const { ctx, fills } = makeCapturingContext();
        installContextSpy(ctx);
        let notify: NotifyIntersections = () => {};
        class Observer {
            constructor(callback: NotifyIntersections) {
                notify = callback;
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        }
        vi.stubGlobal('IntersectionObserver', Observer);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0.9));
        const { container, rerender, unmount } = render(<TrackLevelIndicator trackId="one" height={26} />);
        const canvas = container.querySelector('canvas')!;
        const change = (isIntersecting: boolean) => act(() => notify([intersection(canvas, isIntersecting)]));
        change(true);
        expect(lastUnlitHeight(fills)).toBeLessThan(1);
        change(false);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0));
        change(true);
        expect(lastUnlitHeight(fills)).toBe(26);
        expect(vi.getTimerCount()).toBe(1);
        rerender(<TrackLevelIndicator trackId="one" height={16} />);
        expect(vi.getTimerCount()).toBe(0);
        const resized = container.querySelector('canvas')!;
        act(() => notify([intersection(canvas, true)]));
        expect(vi.getTimerCount()).toBe(0);
        act(() => notify([intersection(resized, true), intersection(resized, false)]));
        expect(vi.getTimerCount()).toBe(0);
        act(() => notify([intersection(resized, true)]));
        expect(vi.getTimerCount()).toBe(1);
        unmount();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('draws a 3px canvas at the height it is given', () => {
        vi.mocked(getTrackAnalyser).mockReturnValue(null);
        const { container } = render(<TrackLevelIndicator trackId="track-1" height={26} />);
        const canvas = container.querySelector('canvas');
        expect([canvas?.style.width, canvas?.style.height]).toEqual(['3px', '26px']);
    });

    it('builds the lit scale once from the meter tokens: green to 62%, amber 76 to 86%, red from 94%', () => {
        const { ctx, gradients } = makeCapturingContext();
        installContextSpy(ctx);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0.05));

        render(<TrackLevelIndicator trackId="track-1" height={26} />);
        fireFrame();
        fireFrame();

        expect(gradients).toEqual([
            {
                from: 26,
                to: 0,
                stops: [
                    [0.62, '#010101'],
                    [0.76, '#020202'],
                    [0.86, '#020202'],
                    [0.94, '#030303'],
                ],
            },
        ]);
    });

    it.each([
        ['silence', 0, 30],
        // 20*log10(0.05) is -26.02 dB, 0.5663 of the -60..0 dB scale.
        ['a signal at -26 dB', 0.05, 30 * (1 - (20 * Math.log10(Math.fround(0.05)) + 60) / 60)],
        ['a signal at full scale', 1, 0],
    ])('leaves the meter unlit above the level for %s', (_case, amplitude, unlit) => {
        const { ctx, fills } = makeCapturingContext();
        installContextSpy(ctx);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(amplitude));

        render(<TrackLevelIndicator trackId="track-1" height={30} />);

        expect(lastUnlitHeight(fills)).toBeCloseTo(unlit, 4);
    });

    it('paints the lit scale over the whole height, then the unlit cover down from the top', () => {
        const { ctx, fills, gradients } = makeCapturingContext();
        installContextSpy(ctx);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0.05));

        render(<TrackLevelIndicator trackId="track-1" height={30} />);

        const unlit = 30 * (1 - (20 * Math.log10(Math.fround(0.05)) + 60) / 60);
        expect(fills.slice(0, 2)).toEqual([
            { style: expect.objectContaining({ gradient: gradients[0] }), y: 0, height: 30 },
            { style: TOKENS['--color-meter-unlit'], y: 0, height: expect.closeTo(unlit, 4) },
        ]);
    });

    it('separates 2px steps with 1px dark lines counted from the bottom', () => {
        const { ctx, fills } = makeCapturingContext();
        installContextSpy(ctx);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(1));

        render(<TrackLevelIndicator trackId="track-1" height={11} />);

        const lines = fills.filter((fill) => fill.style === TOKENS['--color-bg-well']);
        expect(lines.map(({ y, height }) => [y, height])).toEqual([
            [8, 1],
            [5, 1],
            [2, 1],
        ]);
    });

    it('repaints with the new theme colours when the theme changes', async () => {
        const { ctx, fills } = makeCapturingContext();
        installContextSpy(ctx);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0));
        render(<TrackLevelIndicator trackId="track-1" height={26} />);

        await act(async () => {
            document.documentElement.style.setProperty('--color-meter-unlit', '#aaaaaa');
        });

        expect(fills.some((fill) => fill.style === '#aaaaaa')).toBe(true);
    });

    it('releases smoothly toward the floor when the signal drops', () => {
        const { ctx, fills } = makeCapturingContext();
        installContextSpy(ctx);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(1));

        render(<TrackLevelIndicator trackId="track-1" height={100} />);
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0));
        fireFrame();

        // One release step moves 8% of the way to the floor.
        expect(lastUnlitHeight(fills)).toBeCloseTo(8, 4);
    });

    it('reallocates the analyser buffer when fftSize changes between renders', () => {
        const { ctx } = makeCapturingContext();
        installContextSpy(ctx);
        const analyser = makeAnalyser(0.05, 1024);
        vi.mocked(getTrackAnalyser).mockReturnValue(analyser);

        render(<TrackLevelIndicator trackId="track-1" height={26} />);
        fireFrame();
        // Swap the underlying fftSize; the next frame must reallocate the
        // Float32Array rather than reading a stale, mismatched buffer.
        (analyser as unknown as { fftSize: number }).fftSize = 2048;
        fireFrame();

        expect(analyser.getFloatTimeDomainData).toHaveBeenLastCalledWith(expect.objectContaining({ length: 2048 }));
    });

    it('falls back to devicePixelRatio 1 when it is unavailable', () => {
        const { ctx } = makeCapturingContext();
        installContextSpy(ctx);
        const original = window.devicePixelRatio;
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 0 });
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0.05));

        try {
            render(<TrackLevelIndicator trackId="track-1" height={26} />);
            fireFrame();
            expect(ctx.scale).toHaveBeenCalledWith(1, 1);
        } finally {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: original });
        }
    });

    it('handles a missing 2D context without throwing', () => {
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
            configurable: true,
            writable: true,
            value: () => null,
        });
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0.05));
        // Should render and bail out of the effect cleanly (no rAF loop).
        const { container } = render(<TrackLevelIndicator trackId="track-1" height={26} />);
        expect(container.querySelector('canvas')).toBeTruthy();
    });

    it('cancels the animation frame on unmount', () => {
        const { ctx } = makeCapturingContext();
        installContextSpy(ctx);
        const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');
        vi.mocked(getTrackAnalyser).mockReturnValue(makeAnalyser(0.05));

        const { unmount } = render(<TrackLevelIndicator trackId="track-1" height={26} />);
        fireFrame();
        unmount();
        expect(cancelSpy).toHaveBeenCalled();
    });
});
