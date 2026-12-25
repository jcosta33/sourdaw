import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { SCREEN_INSET_PX } from '../../renderers/screenPalette';
import { Goniometer, computeLissajousPoint } from '../Goniometer';

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const getMasterStereoAnalysers = vi.fn();

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterStereoAnalysers: (...args: unknown[]) => getMasterStereoAnalysers(...args),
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

describe('computeLissajousPoint — M/S rotation math', () => {
    it('rotates identical L/R (mono, centred) onto the vertical M axis with zero S', () => {
        const { message, state } = computeLissajousPoint(0.5, 0.5);
        expect(message).toBeCloseTo(0.5 * Math.SQRT2, 5);
        expect(state).toBeCloseTo(0, 5);
    });

    it('rotates fully out-of-phase L/-R onto the horizontal S axis with zero M', () => {
        const { message, state } = computeLissajousPoint(0.5, -0.5);
        expect(message).toBeCloseTo(0, 5);
        expect(state).toBeCloseTo(0.5 * Math.SQRT2, 5);
    });

    it('rotates digital silence to the origin, deterministically', () => {
        const { message, state } = computeLissajousPoint(0, 0);
        expect(message).toBe(0);
        expect(state).toBe(0);
    });
});

describe('Goniometer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getMasterStereoAnalysers.mockReturnValue({
            left: makeAnalyser([1, -1, 0.5]),
            right: makeAnalyser([-1, 1, -0.5]),
        });
    });

    it('should render without crashing', () => {
        renderWithTooltip(<Goniometer />);
        expect(document.body).toBeTruthy();
    });

    it('reads left and right from two independent analysers via getMasterStereoAnalysers', () => {
        renderWithTooltip(<Goniometer />);

        // This is the crux of the fix: the pre-fix Goniometer called
        // getMasterAnalyser() (a single mono-summed analyser) and derived
        // pseudo L/R by splitting its consecutive samples at even/odd
        // indices. That reads adjacent samples of one signal, never a real
        // stereo pair. The fix reads two genuinely independent per-channel
        // analysers instead — asserting this call proves the pair is real.
        expect(getMasterStereoAnalysers).toHaveBeenCalled();
        const { left, right } = getMasterStereoAnalysers.mock.results.at(-1)!.value as {
            left: MockAnalyser;
            right: MockAnalyser;
        };
        expect(left.getFloatTimeDomainData).toHaveBeenCalled();
        expect(right.getFloatTimeDomainData).toHaveBeenCalled();
        // Each channel is read into its own buffer, not sliced out of a
        // shared interleaved one.
        expect(left.getFloatTimeDomainData.mock.calls[0]![0]).not.toBe(right.getFloatTimeDomainData.mock.calls[0]![0]);
    });
});

function makeFakeContext() {
    const methods = {
        fillRect: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        stroke: vi.fn(),
        fillText: vi.fn(),
        drawImage: vi.fn(),
        getImageData: vi.fn(),
        putImageData: vi.fn(),
        setLineDash: vi.fn(),
        setTransform: vi.fn(),
    };
    const shadowBlur = vi.fn();
    const ctx = { ...methods, globalAlpha: 1, globalCompositeOperation: 'source-over' };
    Object.defineProperty(ctx, 'shadowBlur', { get: () => 0, set: shadowBlur });
    return { ctx: ctx as unknown as CanvasRenderingContext2D, methods, shadowBlur };
}

describe('Goniometer — per-frame drawing', () => {
    let visible: ReturnType<typeof makeFakeContext>;
    let trail: ReturnType<typeof makeFakeContext>;

    beforeEach(() => {
        visible = makeFakeContext();
        trail = makeFakeContext();
        // The first 2d context is the visible canvas; the second is the offscreen trail.
        const contexts = [visible.ctx, trail.ctx];
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
            (() => contexts.shift() ?? null) as unknown as typeof HTMLCanvasElement.prototype.getContext
        );
        vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
        getMasterStereoAnalysers.mockReturnValue({
            left: makeAnalyser([1, -1, 0.5]),
            right: makeAnalyser([-1, 1, -0.5]),
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('sets the M, L, R and S labels SCREEN_INSET_PX in from their edges', () => {
        renderWithTooltip(<Goniometer size={120} />);
        const calls = visible.methods.fillText.mock.calls;
        expect(calls).toContainEqual(['M', 60, SCREEN_INSET_PX]);
        expect(calls).toContainEqual(['L', SCREEN_INSET_PX, SCREEN_INSET_PX]);
        expect(calls).toContainEqual(['R', 120 - SCREEN_INSET_PX, SCREEN_INSET_PX]);
        expect(calls).toContainEqual(['S', 120 - SCREEN_INSET_PX, 60]);
    });

    it('never writes shadowBlur, so points are drawn without a glow pass', () => {
        renderWithTooltip(<Goniometer />);
        expect(visible.shadowBlur).not.toHaveBeenCalled();
        expect(trail.shadowBlur).not.toHaveBeenCalled();
    });

    it('does not read or write pixel buffers per frame', () => {
        renderWithTooltip(<Goniometer />);
        expect(visible.methods.getImageData).not.toHaveBeenCalled();
        expect(visible.methods.putImageData).not.toHaveBeenCalled();
        expect(trail.methods.getImageData).not.toHaveBeenCalled();
        expect(trail.methods.putImageData).not.toHaveBeenCalled();
    });

    it('draws the points on the offscreen trail and blits that trail onto the visible canvas', () => {
        renderWithTooltip(<Goniometer />);
        expect(trail.methods.fillRect).toHaveBeenCalled();
        expect(visible.methods.drawImage).toHaveBeenCalledTimes(1);
    });

    it('backs the visible canvas and the trail at the device ratio, and blits the trail at CSS size', () => {
        vi.stubGlobal('devicePixelRatio', 2);
        try {
            const { container } = renderWithTooltip(<Goniometer size={120} />);
            const canvas = container.querySelector('canvas')!;
            expect(canvas.width).toBe(240);
            expect(canvas.height).toBe(240);
            expect(canvas.style.width).toBe('120px');
            expect(canvas.style.height).toBe('120px');
            expect(trail.methods.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
            expect(visible.methods.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 120, 120);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('plots a known L/R sample at its M/S-rotated point on a size/2 centre with size*0.35 scale', () => {
        // Size defaults to 120: centre 60, scale 42. L=0.6, R=0.2 gives
        // S = (L-R)/√2 horizontally and M = (L+R)/√2 vertically.
        getMasterStereoAnalysers.mockReturnValue({
            left: makeAnalyser([0.6]),
            right: makeAnalyser([0.2]),
        });
        renderWithTooltip(<Goniometer />);

        const pointRects = trail.methods.fillRect.mock.calls.filter(([, , width]) => width === 1.5);
        expect(pointRects).toHaveLength(1);
        const [x, y] = pointRects[0]!;
        // The analysers hand over Float32 samples, so the expected values use the same rounded inputs.
        const left = Math.fround(0.6);
        const right = Math.fround(0.2);
        const side = (left - right) * Math.SQRT1_2;
        const mid = (left + right) * Math.SQRT1_2;
        expect(x).toBeCloseTo(60 + side * 42, 9);
        expect(y).toBeCloseTo(60 - mid * 42, 9);
    });
});
