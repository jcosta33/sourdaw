import { getPreferredRendererBackend, type RendererBackend, type TimelineRenderer } from '../../models/RendererBackend';

import { createCanvasRenderer } from './createCanvasRenderer';
import { createWebGpuRenderer } from './createWebGpuRenderer';

export type TimelineRendererOptions = {
    onDeviceLost?: () => void;
    preferredBackend?: RendererBackend;
};

export async function createTimelineRenderer(
    canvas: HTMLCanvasElement,
    options?: TimelineRendererOptions
): Promise<TimelineRenderer> {
    const backend = options?.preferredBackend ?? getPreferredRendererBackend();
    let renderer: TimelineRenderer | null = null;

    if (backend === 'webgpu') {
        if (options?.onDeviceLost) {
            renderer = await createWebGpuRenderer(canvas, { onDeviceLost: options.onDeviceLost });
        } else {
            renderer = await createWebGpuRenderer(canvas);
        }
    }

    if (!renderer) {
        renderer = createCanvasRenderer(canvas);
    }

    return renderer;
}
