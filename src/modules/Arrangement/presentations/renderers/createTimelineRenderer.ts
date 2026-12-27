import { getPreferredRendererBackend, type RendererBackend, type TimelineRenderer } from '../../models/RendererBackend';

import { createCanvasRenderer } from './createCanvasRenderer';
import { createWebGpuRenderer, type WebGpuRendererOptions } from './createWebGpuRenderer';

export type TimelineRendererOptions = {
    onDeviceLost?: () => void;
    onWebGpuContextLocked?: () => void;
    preferredBackend?: RendererBackend;
};

function buildWebGpuOptions(
    options: TimelineRendererOptions | undefined,
    onContextLocked: () => void
): WebGpuRendererOptions | undefined {
    if (!options?.onDeviceLost && !options?.onWebGpuContextLocked) {
        return undefined;
    }
    const webGpuOptions: WebGpuRendererOptions = {};
    if (options.onDeviceLost) {
        webGpuOptions.onDeviceLost = options.onDeviceLost;
    }
    if (options.onWebGpuContextLocked) {
        webGpuOptions.onContextLocked = onContextLocked;
    }
    return webGpuOptions;
}

export async function createTimelineRenderer(
    canvas: HTMLCanvasElement,
    options?: TimelineRendererOptions
): Promise<TimelineRenderer> {
    const backend = options?.preferredBackend ?? getPreferredRendererBackend();

    if (backend !== 'webgpu') {
        return createCanvasRenderer(canvas);
    }

    const lockState: { locked: boolean } = { locked: false };
    const webGpuOptions = buildWebGpuOptions(options, () => {
        lockState.locked = true;
    });
    let renderer: TimelineRenderer | null;
    if (webGpuOptions) {
        renderer = await createWebGpuRenderer(canvas, webGpuOptions);
    } else {
        renderer = await createWebGpuRenderer(canvas);
    }

    if (renderer) {
        return renderer;
    }

    if (lockState.locked && options?.onWebGpuContextLocked) {
        options.onWebGpuContextLocked();
        return {
            backend: 'canvas2d',
            render: () => {},
            resize: () => {},
            dispose: () => {},
        };
    }

    return createCanvasRenderer(canvas);
}
