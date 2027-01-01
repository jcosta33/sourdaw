import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type TimelineRenderer } from '../../../models/RendererBackend';
import { getPreferredRendererBackend } from '../../../models/RendererBackend';
import { createCanvasRenderer } from '../createCanvasRenderer';
import { createTimelineRenderer } from '../createTimelineRenderer';
import { createWebGpuRenderer } from '../createWebGpuRenderer';

vi.mock('../../../models/RendererBackend', () => ({
    getPreferredRendererBackend: vi.fn(),
}));

vi.mock('../createWebGpuRenderer', () => ({
    createWebGpuRenderer: vi.fn(),
}));

vi.mock('../createCanvasRenderer', () => ({
    createCanvasRenderer: vi.fn(),
}));

function stubRenderer(backend: TimelineRenderer['backend']): TimelineRenderer {
    return {
        backend,
        render: vi.fn(),
        resize: vi.fn(),
        dispose: vi.fn(),
    };
}

describe('createTimelineRenderer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('uses canvas when preferred backend is canvas2d', async () => {
        const canvasStub = stubRenderer('canvas2d');
        vi.mocked(getPreferredRendererBackend).mockReturnValue('canvas2d');
        vi.mocked(createCanvasRenderer).mockReturnValue(canvasStub);

        const canvas = document.createElement('canvas');
        const result = await createTimelineRenderer(canvas);

        expect(createCanvasRenderer).toHaveBeenCalledWith(canvas);
        expect(result).toBe(canvasStub);
    });

    it('uses webgpu when preferred and creation succeeds', async () => {
        const gpuStub = stubRenderer('webgpu');
        vi.mocked(getPreferredRendererBackend).mockReturnValue('webgpu');
        vi.mocked(createWebGpuRenderer).mockResolvedValue(gpuStub);

        const canvas = document.createElement('canvas');
        const result = await createTimelineRenderer(canvas);

        expect(createWebGpuRenderer).toHaveBeenCalledWith(canvas);
        expect(result).toBe(gpuStub);
    });

    it('falls back to canvas when webgpu path returns null', async () => {
        const canvasStub = stubRenderer('canvas2d');
        vi.mocked(getPreferredRendererBackend).mockReturnValue('webgpu');
        vi.mocked(createWebGpuRenderer).mockResolvedValue(null);
        vi.mocked(createCanvasRenderer).mockReturnValue(canvasStub);

        const canvas = document.createElement('canvas');
        const result = await createTimelineRenderer(canvas);

        expect(result).toBe(canvasStub);
    });

    it('calls createWebGpuRenderer with one argument when onDeviceLost is omitted', async () => {
        const gpuStub = stubRenderer('webgpu');
        vi.mocked(getPreferredRendererBackend).mockReturnValue('webgpu');
        vi.mocked(createWebGpuRenderer).mockResolvedValue(gpuStub);

        const canvas = document.createElement('canvas');
        await createTimelineRenderer(canvas, {});

        expect(createWebGpuRenderer).toHaveBeenCalledExactlyOnceWith(canvas);
    });

    it('forwards onDeviceLost to createWebGpuRenderer when provided', async () => {
        const gpuStub = stubRenderer('webgpu');
        const onDeviceLost = vi.fn();
        vi.mocked(getPreferredRendererBackend).mockReturnValue('webgpu');
        vi.mocked(createWebGpuRenderer).mockResolvedValue(gpuStub);

        const canvas = document.createElement('canvas');
        const result = await createTimelineRenderer(canvas, { onDeviceLost });

        expect(createWebGpuRenderer).toHaveBeenCalledExactlyOnceWith(canvas, { onDeviceLost });
        expect(result).toBe(gpuStub);
    });

    it('skips createWebGpuRenderer when preferredBackend is canvas2d', async () => {
        const canvasStub = stubRenderer('canvas2d');
        vi.mocked(getPreferredRendererBackend).mockReturnValue('webgpu');
        vi.mocked(createCanvasRenderer).mockReturnValue(canvasStub);

        const canvas = document.createElement('canvas');
        const result = await createTimelineRenderer(canvas, {
            preferredBackend: 'canvas2d',
            onDeviceLost: vi.fn(),
        });

        expect(createWebGpuRenderer).not.toHaveBeenCalled();
        expect(createCanvasRenderer).toHaveBeenCalledExactlyOnceWith(canvas);
        expect(result).toBe(canvasStub);
    });

    it('notifies onWebGpuContextLocked and returns a no-op canvas2d renderer when WebGPU locks the canvas and fails', async () => {
        const onWebGpuContextLocked = vi.fn();
        vi.mocked(getPreferredRendererBackend).mockReturnValue('webgpu');
        vi.mocked(createWebGpuRenderer).mockImplementationOnce(async (_canvas, options) => {
            options?.onContextLocked?.();
            return null;
        });

        const canvas = document.createElement('canvas');
        const result = await createTimelineRenderer(canvas, { onWebGpuContextLocked });

        expect(onWebGpuContextLocked).toHaveBeenCalledOnce();
        expect(createCanvasRenderer).not.toHaveBeenCalled();
        expect(result.backend).toBe('canvas2d');
        expect(() => {
            result.render({} as Parameters<TimelineRenderer['render']>[0]);
            result.resize(640, 240);
            result.dispose();
        }).not.toThrow();
    });
});
