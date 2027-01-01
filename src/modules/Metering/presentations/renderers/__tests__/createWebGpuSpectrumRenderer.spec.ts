import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWebGpuSpectrumRenderer } from '../createWebGpuSpectrumRenderer';

/**
 * `createWebGpuSpectrumRenderer` owns the heatmap history ring buffer and the
 * device-loss lifecycle. Each render with `showHeatmap=true` copies `freqData`
 * into `heatmapHistory` at `currentHistoryHead * numBins`, then advances the
 * head modulo `HISTORY_COUNT` (120). The spec stubs the WebGPU device so it can
 * capture each `writeBuffer` call's payload, assert exactly which slice of the
 * ring received the new frame, and observe device loss and cleanup.
 */

const NUM_BINS = 8;
const HISTORY_COUNT = 120;

type FakeDeviceLostInfo = Pick<GPUDeviceLostInfo, 'reason' | 'message'>;

type RenderHandles = {
    writeBuffer: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    submit: ReturnType<typeof vi.fn>;
    draw: ReturnType<typeof vi.fn>;
    getCurrentTexture: ReturnType<typeof vi.fn>;
};

type FakeDevice = {
    createShaderModule: ReturnType<typeof vi.fn>;
    createRenderPipeline: ReturnType<typeof vi.fn>;
    createBuffer: ReturnType<typeof vi.fn>;
    createBindGroup: ReturnType<typeof vi.fn>;
    queue: { writeBuffer: ReturnType<typeof vi.fn>; submit: ReturnType<typeof vi.fn> };
    createCommandEncoder: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    lost: Promise<FakeDeviceLostInfo>;
};

type InstalledWebGpu = {
    handles: RenderHandles;
    device: FakeDevice;
    adapter: { requestDevice: ReturnType<typeof vi.fn> };
    getContext: ReturnType<typeof vi.fn>;
    lost: Promise<FakeDeviceLostInfo>;
    loseDevice: (info?: FakeDeviceLostInfo) => void;
    rejectDeviceLost: (error: unknown) => void;
};

function install_webgpu(canvas: HTMLCanvasElement): InstalledWebGpu {
    const writeBuffer = vi.fn();
    const submit = vi.fn();
    const draw = vi.fn();
    const getCurrentTexture = vi.fn(() => ({
        createView: vi.fn(() => ({ id: 'view' })),
    }));

    let resolveLost!: (info: FakeDeviceLostInfo) => void;
    let rejectLost!: (error: unknown) => void;
    const lost = new Promise<FakeDeviceLostInfo>((resolve, reject) => {
        resolveLost = resolve;
        rejectLost = reject;
    });
    let lostSettled = false;
    const loseDevice = (info: FakeDeviceLostInfo = { reason: 'unknown', message: 'gpu crash' }): void => {
        if (!lostSettled) {
            lostSettled = true;
            resolveLost(info);
        }
    };
    const rejectDeviceLost = (error: unknown): void => {
        if (!lostSettled) {
            lostSettled = true;
            rejectLost(error);
        }
    };
    const destroy = vi.fn(() => {
        loseDevice({ reason: 'destroyed', message: '' });
    });

    const device: FakeDevice = {
        createShaderModule: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: vi.fn(() => ({})) })),
        createBuffer: vi.fn(({ size }: { size: number }) => ({ id: `buf-${size}`, size })),
        createBindGroup: vi.fn(() => ({ id: 'bindgroup' })),
        queue: {
            writeBuffer,
            submit,
        },
        createCommandEncoder: vi.fn(() => ({
            beginRenderPass: vi.fn(() => ({
                setPipeline: vi.fn(),
                setBindGroup: vi.fn(),
                draw,
                end: vi.fn(),
            })),
            finish: vi.fn(() => ({})),
        })),
        destroy,
        lost,
    };

    const adapter = {
        requestDevice: vi.fn().mockResolvedValue(device),
    };

    const gpu = {
        requestAdapter: vi.fn().mockResolvedValue(adapter),
        getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm'),
    };

    const context = {
        configure: vi.fn(),
        getCurrentTexture,
    };

    const getContext = vi.fn((contextId: string) => (contextId === 'webgpu' ? context : null));

    Object.defineProperty(canvas, 'getContext', {
        configurable: true,
        value: getContext,
    });
    Object.defineProperty(navigator, 'gpu', {
        configurable: true,
        value: gpu,
    });
    vi.stubGlobal('GPUBufferUsage', {
        STORAGE: 4,
        COPY_DST: 2,
        UNIFORM: 16,
    });

    return {
        handles: { writeBuffer, destroy, submit, draw, getCurrentTexture },
        device,
        adapter,
        getContext,
        lost,
        loseDevice,
        rejectDeviceLost,
    };
}

describe('createWebGpuSpectrumRenderer', () => {
    let canvas: HTMLCanvasElement;
    const originalDevicePixelRatio = window.devicePixelRatio;

    beforeEach(() => {
        canvas = document.createElement('canvas');
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
    });

    afterEach(() => {
        Reflect.deleteProperty(navigator, 'gpu');
        vi.unstubAllGlobals();
        Object.defineProperty(window, 'devicePixelRatio', {
            configurable: true,
            value: originalDevicePixelRatio,
        });
    });

    it('returns null when navigator.gpu is unavailable', async () => {
        // No gpu property set on navigator.
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);

        expect(renderer).toBeNull();
    });

    it('returns null when requestAdapter resolves to null', async () => {
        Object.defineProperty(navigator, 'gpu', {
            configurable: true,
            value: {
                requestAdapter: vi.fn().mockResolvedValue(null),
                getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm'),
            },
        });

        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);

        expect(renderer).toBeNull();
    });

    it('returns null without destroying a device when requestDevice rejects (try/catch)', async () => {
        const { adapter, handles } = install_webgpu(canvas);
        adapter.requestDevice.mockRejectedValueOnce(new Error('device lost'));
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);

        expect(renderer).toBeNull();
        expect(handles.destroy).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });

    it('returns a renderer with render/resize/dispose when the device is available', async () => {
        install_webgpu(canvas);

        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);

        expect(renderer).not.toBeNull();
        expect(typeof renderer?.render).toBe('function');
        expect(typeof renderer?.resize).toBe('function');
        expect(typeof renderer?.dispose).toBe('function');
    });

    it('writes freq data and params on a non-heatmap render, but skips the heatmap buffer', async () => {
        const { handles } = install_webgpu(canvas);
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);
        if (!renderer) {
            throw new Error('renderer was null');
        }

        const freq = new Float32Array(NUM_BINS);
        renderer.render(freq, false);

        // Two writeBuffer calls: freqBuf and paramBuf. Heatmap buffer is skipped.
        expect(handles.writeBuffer).toHaveBeenCalledTimes(2);
        // First write is the freq data into buf of size NUM_BINS * 4.
        expect(handles.writeBuffer.mock.calls[0]?.[1]).toBe(0);
        expect(handles.writeBuffer.mock.calls[0]?.[2]).toBe(freq);
    });

    it('writes the heatmap buffer and rotates the history head on each heatmap render', async () => {
        const { handles } = install_webgpu(canvas);
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);
        if (!renderer) {
            throw new Error('renderer was null');
        }

        // Frame A: freqData all 0.1.
        const frameA = new Float32Array(NUM_BINS).fill(0.1);
        renderer.render(frameA, true);

        // On a heatmap render: 3 writeBuffer calls (heatmap, freq, params).
        const heatmapCallsA = handles.writeBuffer.mock.calls.filter((call: unknown[]) => {
            const data = call[2] as Float32Array;
            // The heatmap buffer is the largest: NUM_BINS * HISTORY_COUNT.
            return data.length === NUM_BINS * HISTORY_COUNT;
        });
        expect(heatmapCallsA).toHaveLength(1);
        const heatmapPayloadA = heatmapCallsA[0]?.[2] as Float32Array;

        // History head was 0 → frame A occupies indices [0..NUM_BINS-1].
        for (let i = 0; i < NUM_BINS; i += 1) {
            expect(heatmapPayloadA[i]).toBeCloseTo(0.1, 5);
        }
        // The next slot (head 1) should still be 0 (not yet written).
        expect(heatmapPayloadA[NUM_BINS]).toBe(0);

        // Frame B: freqData all 0.9 — head should have advanced to slot 1.
        const frameB = new Float32Array(NUM_BINS).fill(0.9);
        renderer.render(frameB, true);

        const heatmapCallsB = handles.writeBuffer.mock.calls.filter((call: unknown[]) => {
            const data = call[2] as Float32Array;
            return data.length === NUM_BINS * HISTORY_COUNT;
        });
        // Two heatmap writes now (one from frameA, one from frameB).
        expect(heatmapCallsB).toHaveLength(2);
        const heatmapPayloadB = heatmapCallsB[1]?.[2] as Float32Array;

        // Slot 1 (indices NUM_BINS..2*NUM_BINS-1) now holds frameB.
        for (let i = 0; i < NUM_BINS; i += 1) {
            expect(heatmapPayloadB[NUM_BINS + i]).toBeCloseTo(0.9, 5);
        }
        // Slot 0 still holds frameA.
        for (let i = 0; i < NUM_BINS; i += 1) {
            expect(heatmapPayloadB[i]).toBeCloseTo(0.1, 5);
        }
    });

    it('wraps the history head back to 0 after HISTORY_COUNT frames', async () => {
        const { handles } = install_webgpu(canvas);
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);
        if (!renderer) {
            throw new Error('renderer was null');
        }

        // Fill HISTORY_COUNT frames so the head wraps from 119 → 0.
        for (let f = 0; f < HISTORY_COUNT; f += 1) {
            renderer.render(new Float32Array(NUM_BINS).fill(f / HISTORY_COUNT), true);
        }

        // The HISTORY_COUNT-th write put frame index 119 at slot 119, advancing
        // head to 0. The next render must land at slot 0, overwriting frame 0.
        const wrapFrame = new Float32Array(NUM_BINS).fill(0.777);
        renderer.render(wrapFrame, true);

        const heatmapWrites = handles.writeBuffer.mock.calls.filter((call: unknown[]) => {
            const data = call[2] as Float32Array;
            return data.length === NUM_BINS * HISTORY_COUNT;
        });
        const lastPayload = heatmapWrites[heatmapWrites.length - 1]?.[2] as Float32Array;

        // Slot 0 (the wrap target) must now hold 0.777, not frame-0's value (~0).
        for (let i = 0; i < NUM_BINS; i += 1) {
            expect(lastPayload[i]).toBeCloseTo(0.777, 5);
        }
    });

    it('resize sets canvas backing-store and CSS dimensions using devicePixelRatio', async () => {
        install_webgpu(canvas);
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);
        if (!renderer) {
            throw new Error('renderer was null');
        }

        renderer.resize(400, 200);

        // dpr is 2 in this spec → backing store is 800x400, CSS is 400x200px.
        expect(canvas.width).toBe(800);
        expect(canvas.height).toBe(400);
        expect(canvas.style.width).toBe('400px');
        expect(canvas.style.height).toBe('200px');
    });

    it('dispose destroys the device', async () => {
        const { handles } = install_webgpu(canvas);
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000);
        if (!renderer) {
            throw new Error('renderer was null');
        }

        renderer.dispose();

        expect(handles.destroy).toHaveBeenCalledTimes(1);
    });

    it('reports an unexpected device loss once and stops drawing with the lost device', async () => {
        const { handles, lost, loseDevice } = install_webgpu(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000, { onDeviceLost });
        if (!renderer) {
            throw new Error('renderer was null');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.getCurrentTexture.mockClear();

        loseDevice({ reason: 'unknown', message: 'gpu crash' });
        await lost;

        expect(onDeviceLost).toHaveBeenCalledOnce();

        renderer.render(new Float32Array(NUM_BINS), false);
        renderer.resize(400, 200);

        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();
        expect(canvas.width).toBe(300);
        expect(onDeviceLost).toHaveBeenCalledOnce();
    });

    it('reports a rejected device loss once and stops drawing with the lost device', async () => {
        const { handles, lost, rejectDeviceLost } = install_webgpu(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000, { onDeviceLost });
        if (!renderer) {
            throw new Error('renderer was null');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.getCurrentTexture.mockClear();

        rejectDeviceLost(new Error('device lost rejected'));
        await expect(lost).rejects.toThrow('device lost rejected');

        expect(onDeviceLost).toHaveBeenCalledOnce();

        renderer.render(new Float32Array(NUM_BINS), false);
        renderer.resize(400, 200);

        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();
        expect(canvas.width).toBe(300);
        expect(onDeviceLost).toHaveBeenCalledOnce();
    });

    it('ignores a destroyed device loss and stops drawing with the lost device', async () => {
        const { handles, lost, loseDevice } = install_webgpu(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000, { onDeviceLost });
        if (!renderer) {
            throw new Error('renderer was null');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.getCurrentTexture.mockClear();

        loseDevice({ reason: 'destroyed', message: '' });
        await lost;

        expect(onDeviceLost).not.toHaveBeenCalled();

        renderer.render(new Float32Array(NUM_BINS), false);
        renderer.resize(400, 200);

        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();
        expect(canvas.width).toBe(300);
    });

    it('does not report the destroyed loss from dispose and makes dispose idempotent', async () => {
        const { handles, lost } = install_webgpu(canvas);
        const onDeviceLost = vi.fn();
        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000, { onDeviceLost });
        if (!renderer) {
            throw new Error('renderer was null');
        }
        handles.writeBuffer.mockClear();
        handles.submit.mockClear();
        handles.getCurrentTexture.mockClear();

        renderer.dispose();
        renderer.dispose();
        await lost;

        expect(handles.destroy).toHaveBeenCalledOnce();
        expect(onDeviceLost).not.toHaveBeenCalled();

        renderer.render(new Float32Array(NUM_BINS), true);
        renderer.resize(400, 200);

        expect(handles.writeBuffer).not.toHaveBeenCalled();
        expect(handles.submit).not.toHaveBeenCalled();
        expect(handles.getCurrentTexture).not.toHaveBeenCalled();
        expect(canvas.width).toBe(300);
        expect(onDeviceLost).not.toHaveBeenCalled();
    });

    it('destroys the acquired device when the WebGPU canvas context is unavailable', async () => {
        const { handles, getContext } = install_webgpu(canvas);
        getContext.mockReturnValueOnce(null);
        const onDeviceLost = vi.fn();

        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000, { onDeviceLost });

        expect(renderer).toBeNull();
        expect(handles.destroy).toHaveBeenCalledOnce();
        expect(onDeviceLost).not.toHaveBeenCalled();
    });

    it('destroys the acquired device when renderer setup throws', async () => {
        const { handles, device } = install_webgpu(canvas);
        device.createRenderPipeline.mockImplementationOnce(() => {
            throw new Error('pipeline compilation failed');
        });
        const onDeviceLost = vi.fn();
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

        const renderer = await createWebGpuSpectrumRenderer(canvas, NUM_BINS, 48000, { onDeviceLost });

        expect(renderer).toBeNull();
        expect(handles.destroy).toHaveBeenCalledOnce();
        expect(onDeviceLost).not.toHaveBeenCalled();
        expect(consoleError).toHaveBeenCalledOnce();
        consoleError.mockRestore();
    });
});
