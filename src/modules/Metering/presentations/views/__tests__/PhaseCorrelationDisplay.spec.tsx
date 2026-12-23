import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { SCREEN_INSET_PX, screenColor } from '../../renderers/screenPalette';
import { PhaseCorrelationDisplay } from '../PhaseCorrelationDisplay';

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const getMasterStereoAnalysers = vi.fn();
const meterUpdate = vi.fn((_left: Float32Array, _right: Float32Array) => 0);

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterStereoAnalysers: (...args: unknown[]) => getMasterStereoAnalysers(...args),
    PhaseCorrelationMeter: class {
        update(left: Float32Array, right: Float32Array): number {
            return meterUpdate(left, right);
        }
        get value(): number {
            return 0;
        }
        reset(): void {}
    },
}));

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
        };

        const drawAt = (correlation: number): { fills: TrackFill[]; texts: TrackText[] } => {
            meterUpdate.mockReturnValue(correlation);
            const fills: TrackFill[] = [];
            const texts: TrackText[] = [];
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
});
