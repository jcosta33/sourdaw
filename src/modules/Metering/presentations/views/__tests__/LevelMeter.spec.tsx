import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { screenColor } from '../../renderers/screenPalette';
import { LevelMeter } from '../LevelMeter';

const mocks = vi.hoisted(() => ({
    getMasterPeakLevel: vi.fn<(frameTime?: number) => number | null>(() => 0),
    getTrackPeakLevel: vi.fn(() => 0),
    register: vi.fn(),
    unregister: vi.fn(),
    scheduledTick: null as ((currentTime: DOMHighResTimeStamp, deltaMs: number) => void) | null,
    observedHeight: 100,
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

class LevelMeterResizeObserver {
    private callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
    }

    observe(target: Element): void {
        this.callback(
            [
                {
                    target,
                    contentRect: DOMRectReadOnly.fromRect({ width: 8, height: mocks.observedHeight }),
                } as ResizeObserverEntry,
            ],
            this
        );
    }

    unobserve(): void {}

    disconnect(): void {}
}

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('LevelMeter', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getMasterPeakLevel.mockReturnValue(0);
        mocks.getTrackPeakLevel.mockReturnValue(0);
        mocks.scheduledTick = null;
        mocks.observedHeight = 100;
        globalThis.ResizeObserver = LevelMeterResizeObserver;
    });

    afterEach(() => {
        globalThis.ResizeObserver = OriginalResizeObserver;
    });

    it('should render without crashing', () => {
        renderWithTooltip(<LevelMeter trackId={null} />);
        expect(document.body).toBeTruthy();
    });

    it('should render with useCase bindings', () => {
        renderWithTooltip(<LevelMeter trackId={null} />);
        expect(document.body).toBeTruthy();
    });

    it('should hold transient peak level separately from smoothed VU level', () => {
        const canvasContext = document.createElement('canvas').getContext('2d');
        expect(canvasContext).not.toBeNull();
        const fillRectSpy = vi.spyOn(canvasContext!, 'fillRect');

        mocks.getMasterPeakLevel.mockReturnValue(1);
        renderWithTooltip(<LevelMeter trackId={null} />);

        expect(mocks.scheduledTick).not.toBeNull();
        mocks.scheduledTick!(0, 16);

        const peakHoldCalls = fillRectSpy.mock.calls.filter((call) => call[3] === 1.5);
        expect(peakHoldCalls).toContainEqual([0, 0, 8, 1.5]);
    });

    it('never writes shadowBlur while drawing the peak hold', () => {
        const canvasContext = document.createElement('canvas').getContext('2d')!;
        const fillRectSpy = vi.spyOn(canvasContext, 'fillRect');
        const shadowBlurWrites: unknown[] = [];
        const originalShadowBlur = Object.getOwnPropertyDescriptor(canvasContext, 'shadowBlur');
        Object.defineProperty(canvasContext, 'shadowBlur', {
            configurable: true,
            get: () => 0,
            set: (value: unknown) => {
                shadowBlurWrites.push(value);
            },
        });

        try {
            // A full-scale reading parks the peak hold line on screen.
            mocks.getMasterPeakLevel.mockReturnValue(1);
            renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);
        } finally {
            if (originalShadowBlur) {
                Object.defineProperty(canvasContext, 'shadowBlur', originalShadowBlur);
            }
        }

        expect(fillRectSpy.mock.calls).toContainEqual([0, 0, 8, 1.5]);
        expect(shadowBlurWrites).toEqual([]);
    });

    // A blown-up native output reads as +Infinity. It is a measurement the meter
    // must draw as a full-scale clip, then recover from: Infinity carried into
    // the VU ballistics becomes NaN, and carried into the peak hold it never
    // decays, so one overload frame would otherwise break the meter until remount.
    describe('an infinite peak', () => {
        const drawnArguments = (spy: { mock: { calls: number[][] } }) => spy.mock.calls.flat();

        it('announces "+∞ dB" with a finite numeric value on the infinite frame', () => {
            mocks.getMasterPeakLevel.mockReturnValue(Number.POSITIVE_INFINITY);
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);

            const meter = container.querySelector('[role="meter"]');
            expect(meter!.getAttribute('aria-valuetext')).toBe('+∞ dB');
            expect(Number.isFinite(Number(meter!.getAttribute('aria-valuenow')))).toBe(true);
        });

        it('draws the infinite frame as a full-scale clip', () => {
            const canvasContext = document.createElement('canvas').getContext('2d');
            const fillRectSpy = vi.spyOn(canvasContext!, 'fillRect');

            mocks.getMasterPeakLevel.mockReturnValue(Number.POSITIVE_INFINITY);
            renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);

            expect(fillRectSpy.mock.calls).toContainEqual([0, 0, 8, 100]);
            expect(fillRectSpy.mock.calls).toContainEqual([0, 0, 8, 1.5]);
        });

        it('recovers: the RMS and peak fills stay finite and the hold falls off the top', () => {
            const canvasContext = document.createElement('canvas').getContext('2d');
            const fillRectSpy = vi.spyOn(canvasContext!, 'fillRect');

            mocks.getMasterPeakLevel.mockReturnValue(Number.POSITIVE_INFINITY);
            renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);

            mocks.getMasterPeakLevel.mockReturnValue(0.1);
            fillRectSpy.mockClear();
            // Past the 1500 ms hold duration the hold decays a step per frame.
            for (let frame = 0; frame < 60; frame++) {
                mocks.scheduledTick!(2000 + frame * 16, 16);
            }

            expect(drawnArguments(fillRectSpy).every(Number.isFinite)).toBe(true);
            const lastFrameHold = fillRectSpy.mock.calls.findLast((call) => call[3] === 1.5);
            expect(lastFrameHold).toBeDefined();
            expect(lastFrameHold![1]).toBeGreaterThan(0);
        });
    });

    // ── "no meter tap" and "measured silence" must not paint the same frame ─────
    //
    // getMasterPeakLevel() returns null when the engine has no metering tap in the
    // master chain. Feeding that through the -∞ path draws the same bed-and-gaps
    // frame a genuinely silent mix draws, so a user with audio playing sees a dead
    // meter and debugs the wrong thing (ADR 0012: no silent downgrade).
    describe('master bus with no meter tap', () => {
        it('paints no meter frame at all when the level is unavailable', () => {
            const canvasContext = document.createElement('canvas').getContext('2d');
            expect(canvasContext).not.toBeNull();
            const fillRectSpy = vi.spyOn(canvasContext!, 'fillRect');
            const clearRectSpy = vi.spyOn(canvasContext!, 'clearRect');

            mocks.getMasterPeakLevel.mockReturnValue(null);
            renderWithTooltip(<LevelMeter trackId={null} />);

            expect(mocks.scheduledTick).not.toBeNull();
            mocks.scheduledTick!(0, 16);

            expect(clearRectSpy).toHaveBeenCalledWith(0, 0, 8, 100);
            expect(fillRectSpy).not.toHaveBeenCalled();
        });

        it('announces "unavailable" instead of a level a screen reader would read as silence', () => {
            // Driven live first, so the assertion cannot be satisfied by the
            // pre-tick markup — the attribute has to be moved off a real reading.
            mocks.getMasterPeakLevel.mockReturnValue(0.5);
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);
            const meter = container.querySelector('[role="meter"]');
            expect(meter).not.toBeNull();
            expect(meter!.getAttribute('aria-valuetext')).toBe('-6.0 dB');

            mocks.getMasterPeakLevel.mockReturnValue(null);
            mocks.scheduledTick!(16, 16);

            // aria-valuetext is what assistive tech announces when present, so the
            // blank canvas and the spoken value now agree.
            expect(meter!.getAttribute('aria-valuetext')).toBe('unavailable');
        });

        it('announces the live level again once the tap returns', () => {
            mocks.getMasterPeakLevel.mockReturnValue(null);
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);
            const meter = container.querySelector('[role="meter"]');
            expect(meter!.getAttribute('aria-valuetext')).toBe('unavailable');

            // 0.5 amplitude → 20*log10(0.5) ≈ -6.0 dB.
            mocks.getMasterPeakLevel.mockReturnValue(0.5);
            mocks.scheduledTick!(16, 16);

            expect(meter!.getAttribute('aria-valuetext')).toBe('-6.0 dB');
            expect(meter!.getAttribute('aria-valuenow')).toBe('-6.0');
        });

        it('drops the VU charge so no partial RMS fill survives the outage', () => {
            const canvasContext = document.createElement('canvas').getContext('2d');
            expect(canvasContext).not.toBeNull();
            const fillRectSpy = vi.spyOn(canvasContext!, 'fillRect');

            // Charge the 300 ms VU ballistics at full scale.
            mocks.getMasterPeakLevel.mockReturnValue(1);
            renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);

            mocks.getMasterPeakLevel.mockReturnValue(null);
            mocks.scheduledTick!(16, 16);
            fillRectSpy.mockClear();

            // First recovered frame is silent. A retained VU charge (~0.049 linear,
            // ≈ -26 dB, ≈ 56% of the meter) would paint a partial RMS band here.
            mocks.getMasterPeakLevel.mockReturnValue(0);
            mocks.scheduledTick!(32, 16);

            // Legitimate heights on a silent frame: 100 (the bed), 1 (LED gaps),
            // 0 (the zero-height RMS and peak rects). Anything between is a fill.
            const partialFills = fillRectSpy.mock.calls.filter((call) => {
                const rectHeight = call[3];
                return rectHeight > 1 && rectHeight < 100;
            });
            expect(partialFills).toEqual([]);
        });

        it('drops the held peak so a stale hold line does not survive the outage', () => {
            const canvasContext = document.createElement('canvas').getContext('2d');
            expect(canvasContext).not.toBeNull();
            const fillRectSpy = vi.spyOn(canvasContext!, 'fillRect');

            mocks.getMasterPeakLevel.mockReturnValue(1);
            renderWithTooltip(<LevelMeter trackId={null} />);
            // Full-scale frame parks the hold indicator at the top of the meter.
            mocks.scheduledTick!(0, 16);
            expect(fillRectSpy.mock.calls.filter((call) => call[3] === 1.5)).toContainEqual([0, 0, 8, 1.5]);

            // The tap goes away, then comes back reporting silence — well inside
            // the 1500 ms hold window, so an undropped hold would still be drawn.
            mocks.getMasterPeakLevel.mockReturnValue(null);
            mocks.scheduledTick!(16, 16);
            fillRectSpy.mockClear();
            mocks.getMasterPeakLevel.mockReturnValue(0);
            mocks.scheduledTick!(32, 16);

            expect(fillRectSpy.mock.calls.filter((call) => call[3] === 1.5)).toEqual([]);
        });

        it('still paints the silent-mix frame when the tap measured a real zero', () => {
            const canvasContext = document.createElement('canvas').getContext('2d');
            expect(canvasContext).not.toBeNull();
            const fillRectSpy = vi.spyOn(canvasContext!, 'fillRect');

            // 0 is a measurement: the worklet ran and the block was silent.
            mocks.getMasterPeakLevel.mockReturnValue(0);
            renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);

            // The deep-black bed spanning the full meter — the frame the
            // unavailable case must not produce.
            expect(fillRectSpy.mock.calls).toContainEqual([0, 0, 8, 100]);
        });
    });

    describe('unlit segments and scale marks', () => {
        const DB_MARK_LABELS = ['0', '-6', '-12', '-24', '-48'];
        const labelFor = (container: HTMLElement, text: string): HTMLElement => {
            const label = [...container.querySelectorAll<HTMLElement>('[role="meter"] span')].find(
                (span) => span.textContent === text
            );
            expect(label).toBeDefined();
            return label!;
        };

        it('fills the whole column with the unlit colour before the measured levels are drawn', () => {
            const canvasContext = document.createElement('canvas').getContext('2d');
            expect(canvasContext).not.toBeNull();
            const painted: { args: number[]; style: unknown }[] = [];
            vi.spyOn(canvasContext!, 'fillRect').mockImplementation((x, y, w, h) => {
                painted.push({ args: [x, y, w, h], style: canvasContext!.fillStyle });
            });

            mocks.getMasterPeakLevel.mockReturnValue(0.5);
            renderWithTooltip(<LevelMeter trackId={null} />);
            mocks.scheduledTick!(0, 16);

            const unlitIndex = painted.findIndex((call) => call.style === screenColor.grid());
            const firstMeasuredIndex = painted.findIndex(
                (call) => call.style !== screenColor.grid() && call.style !== screenColor.bed()
            );
            expect(unlitIndex).toBeGreaterThanOrEqual(0);
            expect(painted[unlitIndex]!.args).toEqual([0, 0, 8, 100]);
            expect(unlitIndex).toBeLessThan(firstMeasuredIndex);
        });

        it('centres each scale mark on its dB height and keeps only the top mark inside the column', () => {
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);

            expect(labelFor(container, '0').style.top).toBe('0%');
            // The floor is METER_FLOOR_DB (-60 dB), so each mark sits at (floor - db) / floor.
            expect(labelFor(container, '-6').style.top).toBe('10%');
            expect(labelFor(container, '-12').style.top).toBe('20%');
            expect(labelFor(container, '-24').style.top).toBe('40%');
            expect(labelFor(container, '-48').style.top).toBe('80%');

            expect(labelFor(container, '-12').style.transform).toBe('translateY(-50%)');
            expect(labelFor(container, '0').style.transform).toBe('translateY(0px)');
            expect(labelFor(container, '-48').style.transform).toBe('translateY(-50%)');
        });

        it('hides a scale mark that would sit on the one above it, and keeps it in the DOM', () => {
            // At 40px the marks sit at 0, 4, 8, 16 and 32px. The "0" label is pushed
            // down by half a line, so its drawn centre is 5.5px; "-24" is 10.5px
            // below that, closer than one 11px line, so it is hidden too.
            mocks.observedHeight = 40;
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);

            expect(labelFor(container, '0').classList.contains('invisible')).toBe(false);
            expect(labelFor(container, '-6').classList.contains('invisible')).toBe(true);
            expect(labelFor(container, '-12').classList.contains('invisible')).toBe(true);
            expect(labelFor(container, '-24').classList.contains('invisible')).toBe(true);
            expect(labelFor(container, '-48').classList.contains('invisible')).toBe(false);
        });

        it('shows 0, -24 and -48 at 59px, where "0" and "-12" would be drawn on top of each other', () => {
            // At 59px the marks sit at 0, 5.9, 11.8, 23.6 and 47.2px. The drawn
            // centre of "0" is 5.5px, so "-12" (centre 11.8px) is 6.3px below it.
            mocks.observedHeight = 59;
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);

            const visibleMarks = DB_MARK_LABELS.filter(
                (text) => !labelFor(container, text).classList.contains('invisible')
            );
            expect(visibleMarks).toEqual(['0', '-24', '-48']);
        });

        it('gives the label column an in-flow aria-hidden sizer of five scale lines plus 4px padding', () => {
            // jsdom has no layout, so this pins the markup that gives the column its
            // intrinsic height: the absolutely placed marks contribute none on their own.
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);

            const labelColumn = container.querySelector<HTMLElement>('[role="meter"] > div');
            expect(labelColumn).not.toBeNull();
            const sizer = labelColumn!.querySelector<HTMLElement>(':scope > [aria-hidden="true"]');
            expect(sizer).not.toBeNull();
            expect(sizer!.classList.contains('absolute')).toBe(false);
            expect(sizer!.style.height).toBe('59px');
        });
    });
    it('caps the backing store at a device ratio of 2', () => {
        vi.stubGlobal('devicePixelRatio', 3);
        try {
            const { container } = renderWithTooltip(<LevelMeter trackId={null} />);
            const canvas = container.querySelector('canvas')!;
            // The resize double reports an 8px wide column: 8 x 2 = 16 backing pixels, not 8 x 3.
            expect(canvas.width).toBe(16);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('puts 4px (gap-1) between the scale numbers and the meter, not 1px', () => {
        const { container } = renderWithTooltip(<LevelMeter trackId={null} />);
        const meter = container.querySelector('[role="meter"]');
        expect(meter).toHaveClass('gap-1');
        expect(meter).not.toHaveClass('gap-px');
    });

    it.each([null, 'track-17'])('forwards the exact scheduler frame to the %s peak query', (trackId) => {
        renderWithTooltip(<LevelMeter trackId={trackId} />);
        expect(mocks.scheduledTick).not.toBeNull();
        mocks.scheduledTick!(123.456, 16);
        if (trackId === null) {
            expect(mocks.getMasterPeakLevel).toHaveBeenCalledExactlyOnceWith(123.456);
            expect(mocks.getTrackPeakLevel).not.toHaveBeenCalled();
        } else {
            expect(mocks.getTrackPeakLevel).toHaveBeenCalledExactlyOnceWith(trackId, 123.456);
            expect(mocks.getMasterPeakLevel).not.toHaveBeenCalled();
        }
    });
});
