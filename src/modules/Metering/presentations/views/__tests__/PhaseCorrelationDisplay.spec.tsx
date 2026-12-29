import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { SCREEN_INSET_PX, screenColor } from '../../renderers/screenPalette';
import { PhaseCorrelationDisplay } from '../PhaseCorrelationDisplay';

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const getMasterStereoAnalysers = vi.fn();
const meterUpdate = vi.fn((_left: Float32Array, _right: Float32Array, measured: number) => measured);

type AudioEngineUseCases = typeof import('#/modules/AudioEngine/useCases');

vi.mock('#/modules/AudioEngine/useCases', async () => {
    const actual = await vi.importActual<AudioEngineUseCases>('#/modules/AudioEngine/useCases');
    return {
        getMasterStereoAnalysers: (...args: unknown[]) => getMasterStereoAnalysers(...args),
        PhaseCorrelationMeter: class {
            private meter = new actual.PhaseCorrelationMeter();
            update(left: Float32Array, right: Float32Array): number {
                return meterUpdate(left, right, this.meter.update(left, right));
            }
            get value(): number {
                return 0;
            }
            reset(): void {}
        },
    };
});

type MockAnalyser = { fftSize: number; getFloatTimeDomainData: ReturnType<typeof vi.fn> };

function makeAnalyser(samples: number[]): MockAnalyser {
    return {
        fftSize: samples.length,
        getFloatTimeDomainData: vi.fn((buffer: Float32Array) => {
            buffer.set(samples);
        }),
    };
}

describe('PhaseCorrelationDisplay', () => {
    const leftSamples = [1, 1, 1];
    const rightSamples = [-1, -1, -1];

    beforeEach(() => {
        vi.clearAllMocks();
        meterUpdate.mockReset().mockImplementation((_left, _right, measured) => measured);
        getMasterStereoAnalysers.mockReturnValue({
            left: makeAnalyser(leftSamples),
            right: makeAnalyser(rightSamples),
        });
    });

    it('should render without crashing', () => {
        renderWithTooltip(<PhaseCorrelationDisplay />);
        expect(document.body).toBeTruthy();
    });

    it('feeds the meter genuinely independent left/right channels from getMasterStereoAnalysers', () => {
        renderWithTooltip(<PhaseCorrelationDisplay />);

        // This is the crux of the fix: the pre-fix component called
        // getMasterAnalyser() (a single mono-summed analyser) and derived
        // pseudo L/R by splitting its consecutive samples at even/odd
        // indices — reading adjacent samples of one signal as a stereo pair.
        // The fix reads two genuinely independent per-channel analysers and
        // passes their real content straight to the meter, unmodified.
        expect(getMasterStereoAnalysers).toHaveBeenCalled();
        expect(meterUpdate).toHaveBeenCalled();
        const [left, right] = meterUpdate.mock.calls.at(-1)!;
        expect(Array.from(left)).toEqual(leftSamples);
        expect(Array.from(right)).toEqual(rightSamples);
    });

    it('should never set shadowBlur while drawing', () => {
        const shadowBlurWrites: number[] = [];
        const originalGetContext = HTMLCanvasElement.prototype.getContext;
        const fillRect = vi.fn();
        HTMLCanvasElement.prototype.getContext = (() => ({
            fillRect,
            fillText: vi.fn(),
            setTransform: vi.fn(),
            beginPath: vi.fn(),
            rect: vi.fn(),
            fill: vi.fn(),
            fillStyle: '',
            font: '',
            textAlign: 'left',
            textBaseline: 'alphabetic',
            globalAlpha: 1,
            get shadowBlur(): number {
                return 0;
            },
            set shadowBlur(value: number) {
                shadowBlurWrites.push(value);
            },
        })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

        try {
            renderWithTooltip(<PhaseCorrelationDisplay />);
            expect(fillRect).toHaveBeenCalled();
            expect(shadowBlurWrites).toEqual([]);
        } finally {
            HTMLCanvasElement.prototype.getContext = originalGetContext;
        }
    });

    it('keeps the scale visible during silence and resumes the phase indicator when signal returns', () => {
        const left = [0, 0, 0];
        const right = [0, 0, 0];
        getMasterStereoAnalysers.mockReturnValue({ left: makeAnalyser(left), right: makeAnalyser(right) });

        let nextFrame: FrameRequestCallback | undefined;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            nextFrame = callback;
            return 1;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());

        const fills: Array<{ x: number; w: number; fill: string; marker: boolean }> = [];
        const texts: string[] = [];
        let path: Array<{ x: number; w: number }> = [];
        const ctx = {
            fillStyle: '',
            font: '',
            textAlign: 'left',
            textBaseline: 'alphabetic',
            globalAlpha: 1,
            setTransform: () => {},
            fillRect: (x: number, _y: number, w: number): void => {
                fills.push({ x, w, fill: ctx.fillStyle, marker: w === 2 });
            },
            fillText: (text: string) => texts.push(text),
            beginPath: () => {
                path = [];
            },
            rect: (x: number, _y: number, w: number) => path.push({ x, w }),
            fill: () => {
                for (const segment of path) {
                    fills.push({ ...segment, fill: ctx.fillStyle, marker: false });
                }
            },
        };
        const originalGetContext = HTMLCanvasElement.prototype.getContext;
        const canvasPrototype = HTMLCanvasElement.prototype;
        canvasPrototype.getContext = (() => ctx) as unknown as typeof canvasPrototype.getContext;
        const takeFrame = () => {
            fills.length = 0;
            texts.length = 0;
            if (!nextFrame) {
                throw new Error('No animation frame scheduled');
            }
            nextFrame(0);
        };
        const markers = () => fills.filter((fill) => fill.marker);

        try {
            const { unmount } = renderWithTooltip(<PhaseCorrelationDisplay />);
            expect(markers()).toEqual([]);
            expect(fills).toContainEqual({ x: 80, w: 1, fill: screenColor.gridStrong(), marker: false });
            expect(texts).toEqual(['-1', '0', '+1']);

            left[0] = 1;
            right[0] = 1;
            takeFrame();
            expect(markers()[0]?.x).toBeCloseTo(155, 5);

            right[0] = -1;
            for (let frame = 0; frame < 20; frame += 1) {
                takeFrame();
            }
            expect(markers()[0]?.x).toBeLessThan(79);

            right[0] = 0;
            for (let frame = 0; frame < 20; frame += 1) {
                takeFrame();
            }
            expect(markers()[0]?.x).toBeGreaterThan(79);

            left[0] = 0;
            takeFrame();
            expect(markers()).toEqual([]);
            expect(
                fills.every(
                    (fill) =>
                        fill.fill !== screenColor.meterSafe() &&
                        fill.fill !== screenColor.meterHot() &&
                        fill.fill !== screenColor.meterClip(),
                ),
            ).toBe(true);

            right[0] = 1;
            takeFrame();
            expect(markers()).toHaveLength(1);
            unmount();
        } finally {
            canvasPrototype.getContext = originalGetContext;
            vi.unstubAllGlobals();
        }
    });

    describe('zone colour and marker position at the thresholds', () => {
        type FillCall = { x: number; y: number; w: number; fill: string };
        type FakeContext = {
            fillStyle: string;
            font: string;
            textAlign: string;
            textBaseline: string;
            globalAlpha: number;
            fillRect: (x: number, y: number, w: number, h: number) => void;
            fillText: () => void;
            setTransform: () => void;
            beginPath: () => void;
            rect: () => void;
            fill: () => void;
        };

        /**
         * Draws one frame with the mocked meter reporting `correlation` and returns the
         * last 2px-wide rect, which is the marker (drawn after the fill segments).
         */
        const drawFrameAt = (correlation: number): FillCall => {
            meterUpdate.mockReturnValue(correlation);
            const fills: FillCall[] = [];
            const ctx: FakeContext = {
                fillStyle: '',
                font: '',
                textAlign: 'left',
                textBaseline: 'alphabetic',
                globalAlpha: 1,
                fillRect: (x, y, w) => {
                    fills.push({ x, y, w, fill: ctx.fillStyle });
                },
                fillText: () => {},
                setTransform: () => {},
                beginPath: () => {},
                rect: () => {},
                fill: () => {},
            };
            const originalGetContext = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = (() =>
                ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext;
            try {
                renderWithTooltip(<PhaseCorrelationDisplay width={160} height={24} />);
            } finally {
                HTMLCanvasElement.prototype.getContext = originalGetContext;
            }
            const markers = fills.filter((call) => call.w === 2);
            return markers[markers.length - 1]!;
        };

        // With width 160 the centre is x=80 and the indicator spans 76px either side, minus 4px inset.
        // The marker is 2px wide, centred on the indicator.

        it('is safe just above +0.5 and marks x = 80 + 0.51 * 76 - 1', () => {
            const marker = drawFrameAt(0.51);
            expect(marker.fill).toBe(screenColor.meterSafe());
            expect(marker.x).toBeCloseTo(80 + 0.51 * 76 - 1, 5);
        });

        it('is hot at exactly +0.5 and marks x = 80 + 0.5 * 76 - 1', () => {
            const marker = drawFrameAt(0.5);
            expect(marker.fill).toBe(screenColor.meterHot());
            expect(marker.x).toBeCloseTo(80 + 0.5 * 76 - 1, 5);
        });

        it('is clipped at exactly 0 and marks x = 79', () => {
            const marker = drawFrameAt(0);
            expect(marker.fill).toBe(screenColor.meterClip());
            expect(marker.x).toBeCloseTo(79, 5);
        });
    });

    describe('unlit track and label insets', () => {
        type TrackFill = { x: number; w: number; fill: string; alpha: number };
        type TrackText = { text: string; x: number; y: number };
        type TrackContext = {
            fillStyle: string;
            font: string;
            textAlign: string;
            textBaseline: string;
            globalAlpha: number;
            fillRect: (x: number, y: number, w: number, h: number) => void;
            fillText: (text: string, x: number, y: number) => void;
            setTransform: (...args: number[]) => void;
            beginPath: () => void;
            rect: (x: number, y: number, w: number, h: number) => void;
            fill: () => void;
        };

        /** Segment passes record their rects on the path; each fill() paints them with the fill state in force. */
        const drawAt = (correlation: number): { fills: TrackFill[]; texts: TrackText[] } => {
            meterUpdate.mockReturnValue(correlation);
            const fills: TrackFill[] = [];
            const texts: TrackText[] = [];
            let pathRects: Array<{ x: number; w: number }> = [];
            const ctx: TrackContext = {
                fillStyle: '',
                font: '',
                textAlign: 'left',
                textBaseline: 'alphabetic',
                globalAlpha: 1,
                fillRect: (x, _y, w) => {
                    fills.push({ x, w, fill: ctx.fillStyle, alpha: ctx.globalAlpha });
                },
                fillText: (text, x, y) => {
                    texts.push({ text, x, y });
                },
                setTransform: () => {},
                beginPath: () => {
                    pathRects = [];
                },
                rect: (x, _y, w) => {
                    pathRects.push({ x, w });
                },
                fill: () => {
                    for (const rect of pathRects) {
                        fills.push({ x: rect.x, w: rect.w, fill: ctx.fillStyle, alpha: ctx.globalAlpha });
                    }
                },
            };
            const originalGetContext = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = (() =>
                ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext;
            try {
                renderWithTooltip(<PhaseCorrelationDisplay width={160} height={24} />);
            } finally {
                HTMLCanvasElement.prototype.getContext = originalGetContext;
            }
            return { fills, texts };
        };

        it('paints the unlit track as 3px segments with 1px gaps, not one solid bar', () => {
            const { fills } = drawAt(0.75);
            const track = fills.filter((call) => call.fill === screenColor.grid() && call.alpha === 1);
            expect(track.map((call) => call.x)).toEqual(expect.arrayContaining([2, 6, 10]));
            expect(track.every((call) => call.w <= 3)).toBe(true);
        });

        it('sets the -1 and +1 labels SCREEN_INSET_PX in from the left, right and bottom edges', () => {
            const { texts } = drawAt(0.75);
            expect(texts).toContainEqual({ text: '-1', x: SCREEN_INSET_PX, y: 24 - SCREEN_INSET_PX });
            expect(texts).toContainEqual({ text: '+1', x: 160 - SCREEN_INSET_PX, y: 24 - SCREEN_INSET_PX });
        });
    });

    describe('segment passes and backing size', () => {
        it('fills each segment pass once, with one rect per segment', () => {
            meterUpdate.mockReturnValue(0.75);
            const counts = { fill: 0, rect: 0 };
            const ctx = {
                fillStyle: '',
                font: '',
                textAlign: 'left',
                textBaseline: 'alphabetic',
                globalAlpha: 1,
                setTransform: vi.fn(),
                beginPath: vi.fn(),
                fillRect: vi.fn(),
                fillText: vi.fn(),
                rect: () => {
                    counts.rect += 1;
                },
                fill: () => {
                    counts.fill += 1;
                },
            };
            const originalGetContext = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = (() =>
                ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext;
            try {
                renderWithTooltip(<PhaseCorrelationDisplay width={160} height={24} />);
            } finally {
                HTMLCanvasElement.prototype.getContext = originalGetContext;
            }
            // Track: 39 segments from x=2 to 158. Indicator from x=80 to 137: 15 segments. Two fills in all.
            expect(counts.fill).toBe(2);
            expect(counts.rect).toBe(54);
        });

        it('backs the canvas at the device ratio and sizes it once per effect run', () => {
            vi.stubGlobal('devicePixelRatio', 2);
            const setTransform = vi.fn();
            const originalGetContext = HTMLCanvasElement.prototype.getContext;
            HTMLCanvasElement.prototype.getContext = (() => ({
                setTransform,
                fillStyle: '',
                font: '',
                textAlign: 'left',
                textBaseline: 'alphabetic',
                globalAlpha: 1,
                fillRect: vi.fn(),
                fillText: vi.fn(),
                beginPath: vi.fn(),
                rect: vi.fn(),
                fill: vi.fn(),
            })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
            try {
                const { container } = renderWithTooltip(<PhaseCorrelationDisplay width={160} height={24} />);
                const canvas = container.querySelector('canvas')!;
                expect(canvas.width).toBe(320);
                expect(canvas.height).toBe(48);
                expect(canvas.style.width).toBe('160px');
                expect(canvas.style.height).toBe('24px');
                expect(setTransform).toHaveBeenCalledTimes(1);
                expect(setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
            } finally {
                HTMLCanvasElement.prototype.getContext = originalGetContext;
                vi.unstubAllGlobals();
            }
        });
    });
});
