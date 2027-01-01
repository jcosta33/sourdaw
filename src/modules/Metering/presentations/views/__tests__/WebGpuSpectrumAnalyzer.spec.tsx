/**
 * WebGpuSpectrumAnalyzer spec.
 *
 * A lost WebGPU device must not stay the draw target: the component replaces
 * its canvas, builds a fresh renderer on that canvas, and disposes the lost
 * renderer. Unmounting is an intentional dispose, never reported as a loss.
 */
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebGpuSpectrumAnalyzer } from '../WebGpuSpectrumAnalyzer';

type FakeRenderer = {
    render: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
};

type RendererOptions = { onDeviceLost?: () => void };

type RendererCall = {
    canvas: HTMLCanvasElement;
    numBins: number;
    sampleRate: number;
    options: RendererOptions | undefined;
    renderer: FakeRenderer;
};

const mocks = vi.hoisted(() => {
    const calls: RendererCall[] = [];
    const analyser = {
        frequencyBinCount: 8,
        getFloatFrequencyData: vi.fn(),
    };
    const createWebGpuSpectrumRenderer = vi.fn(
        (canvas: HTMLCanvasElement, numBins: number, sampleRate: number, options?: RendererOptions) => {
            const renderer: FakeRenderer = {
                render: vi.fn(),
                resize: vi.fn(),
                dispose: vi.fn(),
            };
            calls.push({ canvas, numBins, sampleRate, options, renderer });
            return Promise.resolve(renderer);
        }
    );
    return { calls, analyser, createWebGpuSpectrumRenderer };
});

vi.mock('../../renderers/createWebGpuSpectrumRenderer', () => ({
    createWebGpuSpectrumRenderer: mocks.createWebGpuSpectrumRenderer,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getMasterSpectrumAnalyser: vi.fn(() => mocks.analyser),
    getTrackSpectrumAnalyser: vi.fn(() => mocks.analyser),
    getAudioSampleRate: vi.fn(() => 48000),
}));

describe('WebGpuSpectrumAnalyzer', () => {
    let frameCallbacks: FrameRequestCallback[];

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.calls.length = 0;
        frameCallbacks = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frameCallbacks.push(callback);
            return frameCallbacks.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it('recovers on a fresh canvas after device loss and disposes the previous renderer', async () => {
        const { container, unmount } = render(<WebGpuSpectrumAnalyzer />);

        await waitFor(() => expect(mocks.calls).toHaveLength(1));
        const firstCall = mocks.calls[0]!;
        const firstCanvas = container.querySelector('canvas');
        expect(firstCanvas).not.toBeNull();
        expect(firstCall.canvas).toBe(firstCanvas);
        expect(firstCall.numBins).toBe(8);
        expect(firstCall.sampleRate).toBe(48000);
        expect(firstCall.options?.onDeviceLost).toBeTypeOf('function');
        await waitFor(() => expect(firstCall.renderer.resize).toHaveBeenCalledWith(300, 120));

        act(() => {
            firstCall.options?.onDeviceLost?.();
        });

        await waitFor(() => expect(mocks.calls).toHaveLength(2));
        const secondCall = mocks.calls[1]!;
        const secondCanvas = container.querySelector('canvas');
        expect(secondCanvas).not.toBeNull();
        expect(secondCanvas).not.toBe(firstCanvas);
        expect(container.querySelectorAll('canvas')).toHaveLength(1);
        expect(secondCall.canvas).toBe(secondCanvas);
        expect(secondCall.options?.onDeviceLost).toBeTypeOf('function');
        expect(firstCall.renderer.dispose).toHaveBeenCalledOnce();
        await waitFor(() => expect(secondCall.renderer.resize).toHaveBeenCalledWith(300, 120));

        const latestFrame = frameCallbacks[frameCallbacks.length - 1];
        expect(latestFrame).toBeTypeOf('function');
        act(() => {
            latestFrame?.(16);
        });
        expect(secondCall.renderer.render).toHaveBeenCalledOnce();
        expect(firstCall.renderer.render).not.toHaveBeenCalled();

        unmount();
        expect(secondCall.renderer.dispose).toHaveBeenCalledOnce();

        act(() => {
            secondCall.options?.onDeviceLost?.();
        });
        expect(mocks.calls).toHaveLength(2);
    });
});
