import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SPECTRUM_FFT_SIZE, SPECTRUM_PLOT_HEIGHT, SPECTRUM_PLOT_WIDTH } from '../../helpers/grandBouleSpectrumModel';
import { GrandBouleSpectrumView } from '../GrandBouleSpectrumView';

type RecordingCtx = {
    canvas: HTMLCanvasElement;
    drawImage: ReturnType<typeof vi.fn>;
    putImageData: ReturnType<typeof vi.fn>;
    createImageData: (w: number, h: number) => ImageData;
};

function createMockSourceAnalyser() {
    const dedicated = {
        fftSize: 2048,
        smoothingTimeConstant: 0.8,
        frequencyBinCount: SPECTRUM_FFT_SIZE / 2,
        getFloatFrequencyData: vi.fn((data: Float32Array) => {
            data.fill(-50);
        }),
    } as unknown as AnalyserNode;

    const source = {
        fftSize: 256,
        smoothingTimeConstant: 0.4,
        frequencyBinCount: 128,
        context: { createAnalyser: vi.fn(() => dedicated) },
        connect: vi.fn(),
        disconnect: vi.fn(),
    } as unknown as AnalyserNode;

    return { source, dedicated };
}

function baseProps() {
    return {
        deviceId: 'dev-1',
        activeNotes: new Map<number, number>(),
        engineReady: true,
        sustain: 0.76,
        sustainThreshold: 0.15,
        analyser: null as AnalyserNode | null,
        sampleRate: 48_000,
        active: true,
        onPreviewNote: vi.fn(),
        onPreviewHoldChange: vi.fn(),
    };
}

describe('GrandBouleSpectrumView', () => {
    let ctxs: RecordingCtx[];
    let rafCallbacks: Map<number, FrameRequestCallback>;
    let nextRafId: number;
    let reducedMotionMatches: boolean;

    beforeEach(() => {
        ctxs = [];
        rafCallbacks = new Map();
        nextRafId = 1;
        reducedMotionMatches = false;

        vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
            this: HTMLCanvasElement,
            id: string
        ) {
            if (id === '2d') {
                const ctx: RecordingCtx = {
                    canvas: this,
                    drawImage: vi.fn(),
                    putImageData: vi.fn(),
                    createImageData: (w: number, h: number) => new ImageData(w, h),
                };
                ctxs.push(ctx);
                return ctx as unknown as CanvasRenderingContext2D;
            }
            return null;
        } as typeof HTMLCanvasElement.prototype.getContext);

        vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
            const id = nextRafId;
            nextRafId += 1;
            rafCallbacks.set(id, cb);
            return id;
        });
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
            rafCallbacks.delete(id);
        });
        vi.spyOn(window, 'matchMedia').mockImplementation(
            (query: string) =>
                ({
                    matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotionMatches : false,
                    media: query,
                    addEventListener: vi.fn(),
                    removeEventListener: vi.fn(),
                }) as unknown as MediaQueryList
        );
    });

    afterEach(() => {
        Reflect.deleteProperty(document, 'hidden');
        vi.restoreAllMocks();
    });

    const flushRafAt = (timestamp: number): void => {
        const pending = [...rafCallbacks.values()];
        rafCallbacks.clear();
        act(() => {
            for (const cb of pending) {
                cb(timestamp);
            }
        });
    };

    it('renders empty state when no analyser is available', () => {
        render(<GrandBouleSpectrumView {...baseProps()} />);

        expect(screen.getByText('No track analyser is available')).toBeInTheDocument();
        expect(screen.getByText('Track output')).toBeInTheDocument();
        expect(screen.getByText('Now')).toBeInTheDocument();
        expect(screen.getByText('15 s ago')).toBeInTheDocument();
        expect(
            screen.getByRole('img', {
                name: 'Loudness of the track output from A0 to C8 over the last 17 seconds. Click a key to hear it.',
            })
        ).toBeInTheDocument();
    });

    it('auditions notes via pointer and keyboard in Spectrum view', () => {
        const release = vi.fn();
        const props = baseProps();
        props.onPreviewNote.mockReturnValue(release);
        render(<GrandBouleSpectrumView {...props} />);

        const svg = screen.getByRole('img', {
            name: 'Loudness of the track output from A0 to C8 over the last 17 seconds. Click a key to hear it.',
        });
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 273 });
        expect(props.onPreviewNote).toHaveBeenCalledWith(60, 0.8);
        fireEvent.pointerUp(svg, { pointerId: 1 });
        expect(release).toHaveBeenCalledTimes(1);

        const keybed = screen.getByRole('slider', { name: 'Piano keyboard' });
        fireEvent.keyDown(keybed, { key: 'ArrowDown' });
        fireEvent.keyDown(keybed, { key: ' ', repeat: false });
        expect(props.onPreviewNote).toHaveBeenLastCalledWith(61, 0.8);
        fireEvent.keyUp(keybed, { key: ' ' });
        expect(release).toHaveBeenCalledTimes(2);
    });

    it('scrolls canvas rightwards at 30 px/s using the dedicated 16384-bin analyser', async () => {
        const { source } = createMockSourceAnalyser();
        const { container } = render(<GrandBouleSpectrumView {...baseProps()} analyser={source} />);

        await waitFor(() => {
            expect(container.querySelector('canvas')).not.toBeNull();
        });

        const canvas = container.querySelector('canvas');
        expect(canvas).toHaveAttribute('width', String(SPECTRUM_PLOT_WIDTH));
        expect(canvas).toHaveAttribute('height', String(SPECTRUM_PLOT_HEIGHT));
        expect(source.fftSize).toBe(256);

        flushRafAt(0);
        flushRafAt(100); // 100ms * 30px/s = 3 columns

        const ctx = ctxs[0];
        expect(ctx).toBeDefined();
        expect(ctx?.drawImage).toHaveBeenCalledWith(canvas, 3, 0);
        expect(ctx?.putImageData).toHaveBeenCalledTimes(3);
        expect(ctx?.putImageData.mock.calls[0]?.[1]).toBe(0);
        expect(ctx?.putImageData.mock.calls[2]?.[1]).toBe(2);
    });

    it('updates once per second under prefers-reduced-motion and stops rAF when inactive or unmounted', async () => {
        reducedMotionMatches = true;
        const { source } = createMockSourceAnalyser();
        const { container, rerender, unmount } = render(<GrandBouleSpectrumView {...baseProps()} analyser={source} />);

        await waitFor(() => {
            expect(container.querySelector('canvas')).not.toBeNull();
        });
        const ctx = ctxs[0];
        expect(ctx).toBeDefined();

        flushRafAt(0);
        flushRafAt(500);
        expect(ctx?.putImageData).not.toHaveBeenCalled();

        flushRafAt(1000);
        expect(ctx?.drawImage).toHaveBeenCalledWith(ctx?.canvas, 30, 0);
        expect(ctx?.putImageData).toHaveBeenCalledTimes(30);

        rerender(<GrandBouleSpectrumView {...baseProps()} analyser={source} active={false} />);
        expect(rafCallbacks.size).toBe(0);

        rerender(<GrandBouleSpectrumView {...baseProps()} analyser={source} active />);
        await waitFor(() => {
            expect(rafCallbacks.size).toBe(1);
        });
        unmount();
        expect(rafCallbacks.size).toBe(0);
    });

    it('pauses the rAF loop when document becomes hidden and resumes when visible again', async () => {
        let hidden = false;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

        const { source, dedicated } = createMockSourceAnalyser();
        const { container } = render(<GrandBouleSpectrumView {...baseProps()} analyser={source} />);

        await waitFor(() => {
            expect(container.querySelector('canvas')).not.toBeNull();
        });

        flushRafAt(0);
        flushRafAt(100);
        expect(dedicated.getFloatFrequencyData).toHaveBeenCalledTimes(1);
        expect(rafCallbacks.size).toBe(1);

        hidden = true;
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(rafCallbacks.size).toBe(0);
        expect(dedicated.getFloatFrequencyData).toHaveBeenCalledTimes(1);

        hidden = false;
        act(() => {
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(rafCallbacks.size).toBe(1);

        flushRafAt(200);
        flushRafAt(300);
        expect(dedicated.getFloatFrequencyData).toHaveBeenCalledTimes(2);
    });
});
