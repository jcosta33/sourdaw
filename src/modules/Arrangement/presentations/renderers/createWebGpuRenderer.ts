import { subscribeToFontLoads } from '#/utils/UI/canvasFont';

import { type TimelineRenderer } from '../../models/RendererBackend';
import { type TimelineRenderModel } from '../../models/TimelineRenderModel';

import { clearFittedLabels } from './clipLabel';
import { createWebGpuTimelinePipelines } from './createWebGpuTimelinePipelines';
import { BYTES_PER_QUAD, createQuadBatch } from './webGpuQuadBatch';
import { renderWebGpuTimelineFrame, type WebGpuTimelineFrameSurface } from './webGpuTimelineFrame';
import { webGpuTimelinePass } from './webGpuTimelinePass';

const { FLOATS_PER_TEXT_QUAD, INITIAL_QUADS, MAX_LABELS, MAX_QUADS } = webGpuTimelinePass;

export type WebGpuRendererOptions = {
    onDeviceLost?: () => void;
    onContextLocked?: () => void;
};

type WebGpuTimelineSurfaceInput = {
    canvas: HTMLCanvasElement;
    device: GPUDevice;
    format: GPUTextureFormat;
    gpuContext: GPUCanvasContext;
};

function createWebGpuTimelineSurface({
    canvas,
    device,
    format,
    gpuContext,
}: WebGpuTimelineSurfaceInput): WebGpuTimelineFrameSurface {
    const { pipeline, textPipeline, labelCache } = createWebGpuTimelinePipelines(device, format);

    // ─── Vertex buffer (CPU-mapped every frame) ───────────────────────
    const ceiling = Math.min(MAX_QUADS, Math.floor(device.limits.maxBufferSize / BYTES_PER_QUAD));
    const batch = createQuadBatch(INITIAL_QUADS, ceiling);
    const gpuBuffer = {
        current: device.createBuffer({
            size: batch.data.byteLength,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        }),
    };

    const textCpuBuf = new Float32Array(MAX_LABELS * FLOATS_PER_TEXT_QUAD);
    const textGpuBuf = device.createBuffer({
        size: MAX_LABELS * FLOATS_PER_TEXT_QUAD * 4,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });

    return {
        device,
        gpuContext,
        pipeline,
        textPipeline,
        labelCache,
        batch,
        textCpuBuf,
        textGpuBuf,
        gpuBuffer,
        canvasSize: { width: canvas.width, height: canvas.height },
        ceiling,
        waveformBinStep: 1,
    };
}

type WebGpuRendererLifecycleInput = {
    canvas: HTMLCanvasElement;
    device: GPUDevice;
    format: GPUTextureFormat;
    gpuContext: GPUCanvasContext;
    surface: WebGpuTimelineFrameSurface;
    options: WebGpuRendererOptions | undefined;
};

function createWebGpuRendererLifecycle(input: WebGpuRendererLifecycleInput): TimelineRenderer {
    const { canvas, device, format, gpuContext, surface, options } = input;

    let disposed = false;
    let lost = false;

    const watchDeviceLoss = async (): Promise<void> => {
        try {
            const info = await device.lost;
            lost = true;
            if (!disposed && info.reason !== 'destroyed') {
                options?.onDeviceLost?.();
            }
        } catch {
            lost = true;
            if (!disposed) {
                options?.onDeviceLost?.();
            }
        }
    };
    void watchDeviceLoss();

    let lastModel: TimelineRenderModel | null = null;

    // ─── Per-frame render ─────────────────────────────────────────────
    function render(model: TimelineRenderModel): void {
        if (disposed || lost) {
            return;
        }
        lastModel = model;
        renderWebGpuTimelineFrame(surface, model);
    }

    function resize(w: number, h: number): void {
        if (disposed || lost) {
            return;
        }
        const dpr = window.devicePixelRatio || 1;
        const pw = Math.round(w * dpr);
        const ph = Math.round(h * dpr);
        if (pw <= 0 || ph <= 0) {
            return;
        }
        surface.canvasSize.width = pw;
        surface.canvasSize.height = ph;
        canvas.width = pw;
        canvas.height = ph;
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
        gpuContext.configure({ device, format, alphaMode: 'premultiplied' });
    }

    // A face that loads late keeps the font shorthand, so nothing stored under it is stale by key.
    // One may also have loaded while no renderer was listening.
    clearFittedLabels();
    const unsubscribeFontLoads = subscribeToFontLoads(() => {
        clearFittedLabels();
        surface.labelCache.clear();
        if (lastModel) {
            render(lastModel);
        }
    });

    function dispose(): void {
        if (disposed) {
            return;
        }
        disposed = true;
        unsubscribeFontLoads();
        surface.labelCache.dispose();
        surface.textGpuBuf.destroy();
        surface.gpuBuffer.current.destroy();
        device.destroy();
    }

    return { backend: 'webgpu', render, resize, dispose };
}

// ─── Main factory ─────────────────────────────────────────────────────────────
export async function createWebGpuRenderer(
    canvas: HTMLCanvasElement,
    options?: WebGpuRendererOptions
): Promise<TimelineRenderer | null> {
    if (!navigator.gpu) {
        return null;
    }

    let device: GPUDevice | null = null;
    try {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            return null;
        }

        const activeDevice = await adapter.requestDevice();
        device = activeDevice;
        const gpuContext = canvas.getContext('webgpu');
        if (!gpuContext) {
            activeDevice.destroy();
            device = null;
            return null;
        }
        options?.onContextLocked?.();

        const format = navigator.gpu.getPreferredCanvasFormat();
        gpuContext.configure({ device: activeDevice, format, alphaMode: 'premultiplied' });
        const surface = createWebGpuTimelineSurface({
            canvas,
            device: activeDevice,
            format,
            gpuContext,
        });
        return createWebGpuRendererLifecycle({
            canvas,
            device: activeDevice,
            format,
            gpuContext,
            surface,
            options,
        });
    } catch {
        device?.destroy();
        return null;
    }
}
