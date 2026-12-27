import { getPreferredRendererBackend, type RendererBackend, type TimelineRenderer } from '../../models/RendererBackend';

import { createCanvasRenderer } from './createCanvasRenderer';
import { createWebGpuRenderer, type WebGpuRendererOptions } from './createWebGpuRenderer';

export type TimelineRendererOptions = {
    onDeviceLost?: () => void;
    onWebGpuContextLocked?: () => void;
    preferredBackend?: RendererBackend;
};

export async function createTimelineRenderer(
    canvas: HTMLCanvasElement,
    options?: TimelineRendererOptions
): Promise<TimelineRenderer> {
    const backend = options?.preferredBackend ?? getPreferredRendererBackend();
    let renderer: TimelineRenderer | null = null;

    if (backend === 'webgpu') {
        let webGpuLockedCanvas = false;
        const webGpuOptions: WebGpuRendererOptions = {};
        let hasWebGpuOptions = false;

        if (options?.onDeviceLost) {
            webGpuOptions.onDeviceLost = options.onDeviceLost;
            hasWebGpuOptions = true;
        }
        if (options?.onWebGpuContextLocked) {
            webGpuOptions.onContextLocked = () => {
                webGpuLockedCanvas = true;
            };
            hasWebGpuOptions = true;
        }

        if (hasWebGpuOptions) {
            renderer = await createWebGpuRenderer(canvas, webGpuOptions);
        } else {
            renderer = await createWebGpuRenderer(canvas);
        }

        if (!renderer && webGpuLockedCanvas && options?.onWebGpuContextLocked) {
            options.onWebGpuContextLocked();
            return {
                backend: 'canvas2d',
                render: () => {},
                resize: () => {},
                dispose: () => {},
            };
        }
    }

    if (!renderer) {
        renderer = createCanvasRenderer(canvas);
    }

    return renderer;
}
