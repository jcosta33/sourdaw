import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTimelineRenderer } from '../createTimelineRenderer';
import { createCanvasRenderer } from '../createCanvasRenderer';

vi.mock('../../../models/RendererBackend', () => ({ getPreferredRendererBackend: () => 'webgpu' }));
vi.mock('../createCanvasRenderer', () => ({ createCanvasRenderer: vi.fn() }));

afterEach(() => {
    Reflect.deleteProperty(navigator, 'gpu');
    vi.clearAllMocks();
});

describe('timeline renderer device admission', () => {
    it('uses the canvas fallback when the real WebGPU factory cannot obtain a device', async () => {
        const requestDevice = vi.fn().mockRejectedValue(new Error('device refused'));
        const requestAdapter = vi.fn().mockResolvedValue({ requestDevice });
        Object.defineProperty(navigator, 'gpu', { configurable: true, value: { requestAdapter } });
        const canvas = document.createElement('canvas');
        const getContext = vi.spyOn(canvas, 'getContext');
        const fallback = { backend: 'canvas2d' as const, render: vi.fn(), resize: vi.fn(), dispose: vi.fn() };
        vi.mocked(createCanvasRenderer).mockReturnValue(fallback);

        expect(await createTimelineRenderer(canvas)).toBe(fallback);
        expect(requestAdapter).toHaveBeenCalledOnce();
        expect(requestDevice).toHaveBeenCalledOnce();
        expect(getContext).not.toHaveBeenCalled();
        expect(createCanvasRenderer).toHaveBeenCalledExactlyOnceWith(canvas);
    });
});
